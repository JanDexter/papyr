/**
 * The in-browser compile sequence (#35): what runs pdfLaTeX and BibTeX over
 * a project and turns the engine's output into a {@link WorkerCompileResult}.
 *
 * The engine is SwiftLaTeX's pdfTeX (1.40.21, with BibTeX built in), patched
 * by scripts/texlive/patch-engine.mjs and served by this install from
 * /texlive/. It runs in its own classic Web Worker and is reached through an
 * {@link EngineChannel}, so this module never touches a Worker and can be
 * tested against a fake engine (texEngine.test.ts) as well as the real one
 * under Node (texEngine.real.test.ts).
 *
 * Kept free of DOM and store imports: it runs inside compilation.worker.ts.
 */

import type { CompileError, CompileRequest, WorkerCompileResult } from './types';

/** A reply from the engine worker. Mirrors the upstream message shapes. */
export interface EngineReply {
  result: 'ok' | 'failed' | 'progress';
  cmd?: string;
  status?: number;
  log?: string;
  pdf?: ArrayBuffer;
  files?: Array<{ name?: string; path?: string; data: Uint8Array }>;
  error?: string;
  name?: string;
}

/** One request, one reply. Implementations serialise calls. */
export interface EngineChannel {
  call(msg: Record<string, unknown>, transfer?: Transferable[]): Promise<EngineReply>;
}

/** A TeX-tree file the engine downloaded during a compile. */
export interface FetchedTexFile {
  name: string;
  data: Uint8Array;
}

export interface EngineCompileResult extends WorkerCompileResult {
  /** Files to put in the offline package cache. */
  fetched: FetchedTexFile[];
  /** Number of pdfLaTeX passes that ran. */
  passes: number;
  /** Emscripten aborted: the engine cannot run again and must be replaced. */
  crashed: boolean;
}

export interface CompileOptions {
  /** Start from an empty working directory (clean build, or another project). */
  clean: boolean;
  /** Log parser; the worker passes papyr-core's. */
  parseLog: (log: string) => CompileError[];
  onProgress?: (message: string) => void;
}

/** Status the engine reports when Emscripten aborted. The worker restarts it. */
export const ENGINE_CRASHED = -254;

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const BIBLIOGRAPHY_PATTERNS = [/\\bibliography\s*\{/, /\\addbibresource\s*\{/, /\\printbibliography/];

/** Whether a source asks for a bibliography, which needs BibTeX and more passes. */
export function hasBibliographyCommands(texSource: string): boolean {
  return BIBLIOGRAPHY_PATTERNS.some((p) => p.test(stripComments(texSource)));
}

/** `'biber'` when biblatex is loaded with backend=biber (or by default). */
export function detectBibBackend(texSource: string): 'biber' | 'bibtex' {
  const src = stripComments(texSource);
  const re = /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (!m[2].split(',').some((p) => p.trim() === 'biblatex')) continue;
    // biblatex's default backend is biber, so loading it without
    // backend=bibtex needs biber just as much as asking for it does.
    const opts = m[1] ?? '';
    return /backend\s*=\s*bibtex/.test(opts) ? 'bibtex' : 'biber';
  }
  return 'bibtex';
}

function stripComments(src: string): string {
  return src.replace(/(^|[^\\])%.*$/gm, '$1');
}

/**
 * Messages pdfTeX and LaTeX packages print when another pass would change
 * the output: cross-references, citations, hyperref's outlines, and
 * rerunfilecheck's general notice.
 */
const RERUN = /Rerun to get|Label\(s\) may have changed|Please rerun LaTeX|Rerun LaTeX|There were undefined references|Citation\(s\) may have changed/;

const MAX_PASSES = 4;

// ---------------------------------------------------------------------------
// Compile
// ---------------------------------------------------------------------------

function isSafePath(p: string): boolean {
  return p.length > 0 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.includes('\\')
    && !p.split('/').includes('..') && !p.includes('\0');
}

function failure(message: string, log = ''): EngineCompileResult {
  return {
    pdf: null, log, errors: [{ line: 0, message, type: 'error' }],
    auxFiles: new Map(), fetched: [], passes: 0, crashed: false,
  };
}

const AUX_EXTENSIONS = ['.aux', '.bbl', '.toc', '.lof', '.lot', '.out', '.nav', '.snm', '.blg'];
const SYNCTEX_EXTENSIONS = ['.synctex', '.synctex.gz'];

/** Decompresses gzipped bytes using the standard Web Streams API when available. */
async function gunzipToString(bytes: Uint8Array): Promise<string | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return text;
  } catch {
    return null;
  }
}

/**
 * Compile `request` with the engine behind `engine`.
 *
 * pdfLaTeX runs, then BibTeX (upstream runs it after every successful pass,
 * on the root's .aux), then pdfLaTeX again while the log asks for another
 * pass, up to four. A document with a bibliography always gets at least
 * three passes: the first writes the citations, BibTeX turns them into a
 * .bbl, the second typesets it, and the third settles the references.
 */
export async function compileWithEngine(
  engine: EngineChannel,
  request: CompileRequest,
  options: CompileOptions,
): Promise<EngineCompileResult> {
  const { parseLog, onProgress } = options;
  const all = new Map<string, string | Uint8Array>(request.files);
  for (const [p, c] of request.dirtyBuffers) all.set(p, c);

  if (!all.has(request.rootFile)) return failure(`Root file not found: ${request.rootFile}`);
  for (const p of all.keys()) {
    if (!isSafePath(p)) return failure(`The project has a file with an unsafe path: ${p}`);
  }

  const texSources = [...all.entries()]
    .filter(([p]) => p.endsWith('.tex'))
    .map(([, c]) => (typeof c === 'string' ? c : new TextDecoder().decode(c)));
  if (texSources.some((s) => detectBibBackend(s) === 'biber')) {
    // Biber is a Perl program with no WebAssembly build. Running pdfLaTeX
    // anyway would produce a PDF whose citations are all missing, which
    // looks like a broken bibliography rather than a missing tool.
    return failure(
      'This project uses biblatex with Biber. The bundled compiler supports BibTeX. '
      + 'Load it with \\usepackage[backend=bibtex]{biblatex}, use natbib or '
      + '\\bibliography{...} with BibTeX. To use Biber, select Automatic in desktop Settings with pdfLaTeX and Biber installed.',
    );
  }
  const needsBib = texSources.some(hasBibliographyCommands);

  // SwiftLaTeX looks for the PDF beside the input, but pdfTeX writes it
  // in the working directory. Give nested roots a top-level engine alias.
  let mainFile = request.rootFile;
  if (mainFile.includes('/')) {
    mainFile = mainFile.slice(mainFile.lastIndexOf('/') + 1);
    while (all.has(mainFile)) mainFile = 'papyr-' + mainFile;
    all.set(mainFile, all.get(request.rootFile)!);
  }

  const encoder = new TextEncoder();
  const files = [...all.entries()].map(([path, content]) => ({
    path,
    data: typeof content === 'string' ? encoder.encode(content) : content,
  }));

  onProgress?.('Writing the project into the engine…');
  const written = await engine.call({ cmd: 'papyr:project', clean: options.clean, files });
  if (written.result !== 'ok') return failure(written.error || 'The project could not be written into the engine.');
  await engine.call({ cmd: 'setmainfile', url: mainFile });

  let pdf: Uint8Array | null = null;
  let lastLog = '';
  let lastStatus = 0;
  let ok = false;
  let passes = 0;
  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    onProgress?.(pass === 1 ? 'Running pdfLaTeX…' : `Running pdfLaTeX (pass ${pass})…`);
    const r = await engine.call({ cmd: 'compilelatex' });
    passes = pass;
    lastLog = r.log ?? '';
    lastStatus = r.status ?? 0;
    ok = r.result === 'ok';
    if (!ok) break;
    pdf = r.pdf ? new Uint8Array(r.pdf) : null;
    const wantsBibPass = needsBib && pass < 3;
    if (!wantsBibPass && !RERUN.test(lastLog)) break;
  }

  const stem = mainFile.replace(/\.tex$/i, '');
  const read = await engine.call({
    cmd: 'papyr:readfiles',
    paths: [...AUX_EXTENSIONS, ...SYNCTEX_EXTENSIONS].map((e) => stem + e),
  });
  const auxFiles = new Map<string, Uint8Array>();
  for (const f of read.files ?? []) if (f.path) auxFiles.set(f.path, f.data);

  // Extract SyncTeX data if the engine produced a .synctex or .synctex.gz file
  // and keep it out of the auxiliary file cache (#2).
  let synctex: string | null = null;
  const rawSynctex = auxFiles.get(stem + '.synctex');
  const rawSynctexGz = auxFiles.get(stem + '.synctex.gz');
  auxFiles.delete(stem + '.synctex');
  auxFiles.delete(stem + '.synctex.gz');
  if (ok) {
    if (rawSynctex) {
      synctex = new TextDecoder().decode(rawSynctex);
    } else if (rawSynctexGz) {
      synctex = await gunzipToString(rawSynctexGz);
    }
  }

  const fetchedReply = await engine.call({ cmd: 'papyr:fetched' });
  const fetched = (fetchedReply.files ?? [])
    .filter((f): f is { name: string; data: Uint8Array } => typeof f.name === 'string');

  let log = lastLog;
  const errors = annotate(parseLog(lastLog));
  const blg = auxFiles.get(stem + '.blg');
  if (needsBib && blg) {
    const blgText = new TextDecoder().decode(blg);
    log += `\n\n---- BibTeX (${stem}.blg) ----\n${blgText}`;
    errors.push(...bibtexDiagnostics(blgText));
  }
  auxFiles.delete(stem + '.blg');

  if (!ok) {
    if (lastStatus === ENGINE_CRASHED) {
      errors.unshift({ line: 0, message: 'The TeX engine crashed. It will be restarted for the next compile.', type: 'error' });
    } else if (!errors.some((e) => e.type === 'error')) {
      // The engine only hands back a PDF from a run without errors, so a
      // failed run always means "no PDF", even when the log names nothing.
      errors.unshift({ line: 0, message: `pdfLaTeX stopped (status ${lastStatus}) without producing a PDF. See the log.`, type: 'error' });
    }
    pdf = null;
  }

  return {
    pdf, log, errors, auxFiles, synctex, fetched, passes,
    crashed: !ok && lastStatus === ENGINE_CRASHED,
  };
}

/**
 * Adds what the browser build cannot do to a "file not found" error: the TeX
 * tree is a fixed subset of TeX Live, so a missing package is not something
 * a retry will fix.
 */
function annotate(errors: CompileError[]): CompileError[] {
  return errors.map((e) => {
    const m = /File `([^']+)' not found/.exec(e.message);
    if (!m || !/\.(sty|cls|clo|def|cfg|fd|tex|bst)$/.test(m[1])) return e;
    return {
      ...e,
      message: `${e.message} The bundled compiler includes a fixed set of TeX Live packages, `
        + `and ${m[1]} is not among them. Add the file to the project or use an installed TeX distribution in the desktop app.`,
    };
  });
}

/** BibTeX's own complaints, which never reach the TeX log. */
export function bibtexDiagnostics(blg: string): CompileError[] {
  const out: CompileError[] = [];
  for (const line of blg.split(/\r?\n/)) {
    let m: RegExpExecArray | null;
    if ((m = /^I couldn't open (?:database|style) file (.+)$/.exec(line))) {
      out.push({ line: 0, message: `BibTeX could not open ${m[1].trim()}.`, type: 'error' });
    } else if ((m = /^Warning--(.+)$/.exec(line))) {
      out.push({ line: 0, message: `BibTeX: ${m[1].trim()}`, type: 'warning' });
    } else if ((m = /^(.+)---line (\d+) of file (.+)$/.exec(line))) {
      out.push({ line: Number(m[2]), message: `BibTeX: ${m[1].trim()} (${m[3].trim()})`, type: 'error' });
    }
  }
  return out;
}
