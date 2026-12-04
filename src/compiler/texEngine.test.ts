/**
 * The compile sequence against a fake engine (#35).
 *
 * The fake answers the same messages the patched SwiftLaTeX worker does, so
 * what is under test is texEngine.ts itself: how many passes it runs, when
 * it stops, what it reports and what it refuses to run. The real engine
 * compiling real documents is texEngine.real.test.ts and the Playwright
 * run in e2e-selfhost/.
 */
import { describe, it, expect } from 'vitest';
import {
  compileWithEngine, bibtexDiagnostics, detectBibBackend, hasBibliographyCommands,
  ENGINE_CRASHED, type EngineChannel, type EngineReply,
} from './texEngine';
import type { CompileError, CompileRequest } from './types';

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]).buffer; // %PDF-

interface Script {
  /** The log each compilelatex call returns, in order; the last repeats. */
  logs: string[];
  /** Status for a given 1-based pass; default 0. */
  status?: (pass: number) => number;
  blg?: string;
  synctex?: string;
  fetched?: Array<{ name: string; data: Uint8Array }>;
}

function fakeEngine(script: Script) {
  const calls: Array<Record<string, unknown>> = [];
  let pass = 0;
  const channel: EngineChannel = {
    async call(msg): Promise<EngineReply> {
      calls.push(msg);
      switch (msg.cmd) {
        case 'papyr:project': return { result: 'ok' };
        case 'setmainfile': return { result: 'ok' };
        case 'compilelatex': {
          pass++;
          const status = script.status?.(pass) ?? 0;
          const log = script.logs[Math.min(pass, script.logs.length) - 1];
          return status === 0
            ? { result: 'ok', status, log, pdf: PDF }
            : { result: 'failed', status, log };
        }
        case 'papyr:readfiles': {
          const files: NonNullable<EngineReply['files']> = [];
          for (const p of msg.paths as string[]) {
            if (p === 'main.aux') files.push({ path: p, data: new TextEncoder().encode('aux') });
            if (p === 'main.blg' && script.blg) files.push({ path: p, data: new TextEncoder().encode(script.blg) });
            if (p === 'main.synctex' && script.synctex) files.push({ path: p, data: new TextEncoder().encode(script.synctex) });
          }
          return { result: 'ok', files };
        }
        case 'papyr:fetched': return { result: 'ok', files: script.fetched ?? [] };
      }
      return { result: 'failed', error: `unexpected ${String(msg.cmd)}` };
    },
  };
  return { channel, calls, passes: () => calls.filter((c) => c.cmd === 'compilelatex').length };
}

const opts = (parseLog: (l: string) => CompileError[] = () => []) => ({ clean: true, parseLog });

function request(files: Record<string, string>, extra: Partial<CompileRequest> = {}): CompileRequest {
  return {
    projectId: 'p', rootFile: 'main.tex', files: new Map(Object.entries(files)),
    dirtyBuffers: new Map(), cleanBuild: false, ...extra,
  };
}

const PLAIN = '\\documentclass{article}\\begin{document}x\\end{document}';
const WITH_BIB = PLAIN + '\\bibliography{refs}';

describe('compileWithEngine — passes', () => {
  it('runs one pass when nothing asks for another', async () => {
    const e = fakeEngine({ logs: ['Output written on main.pdf'] });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(e.passes()).toBe(1);
    expect(r.passes).toBe(1);
    expect(r.pdf).not.toBeNull();
    expect(r.crashed).toBe(false);
  });

  it.each([
    'LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.',
    '(rerunfilecheck)                Rerun to get outlines right',
    'LaTeX Warning: There were undefined references.',
    'Package natbib Warning: Citation(s) may have changed.',
  ])('runs another pass when the log says so: %s', async (rerun) => {
    const e = fakeEngine({ logs: [rerun, 'clean'] });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.passes).toBe(2);
  });

  it('gives up after four passes when the log never settles', async () => {
    const e = fakeEngine({ logs: ['LaTeX Warning: Label(s) may have changed.'] });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.passes).toBe(4);
  });

  it('gives a document with a bibliography three passes: cite, typeset the .bbl, settle', async () => {
    const e = fakeEngine({ logs: ['clean'] });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': WITH_BIB, 'refs.bib': '@book{k,title={T}}' }), opts());
    expect(r.passes).toBe(3);
  });

  it('looks for a bibliography in every .tex file, not only the root', async () => {
    const e = fakeEngine({ logs: ['clean'] });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN + '\\input{ch}', 'ch.tex': '\\bibliography{refs}' }), opts());
    expect(r.passes).toBe(3);
  });

  it('writes the project, then sets the root file, before compiling', async () => {
    const e = fakeEngine({ logs: ['clean'] });
    await compileWithEngine(e.channel, request({ 'main.tex': PLAIN, 'sub/a.tex': 'a' }), { ...opts(), clean: false });
    const order = e.calls.map((c) => c.cmd);
    expect(order.slice(0, 3)).toEqual(['papyr:project', 'setmainfile', 'compilelatex']);
    const project = e.calls[0] as { clean: boolean; files: Array<{ path: string }> };
    expect(project.clean).toBe(false);
    expect(project.files.map((f) => f.path).sort()).toEqual(['main.tex', 'sub/a.tex']);
  });

  it('lets an unsaved buffer override the saved file', async () => {
    const e = fakeEngine({ logs: ['clean'] });
    await compileWithEngine(e.channel, request({ 'main.tex': 'old' }, { dirtyBuffers: new Map([['main.tex', 'new']]) }), opts());
    const project = e.calls[0] as { files: Array<{ path: string; data: Uint8Array }> };
    expect(new TextDecoder().decode(project.files[0].data)).toBe('new');
  });
});

describe('compileWithEngine — what it reports', () => {
  it('returns the aux files for the cache but keeps the .blg and .synctex out of them', async () => {
    const e = fakeEngine({ logs: ['clean'], blg: 'This is BibTeX', synctex: 'SyncTeX Version:1\nContent:\n' });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': WITH_BIB }), opts());
    expect([...r.auxFiles.keys()]).toEqual(['main.aux']);
    expect(r.synctex).toBe('SyncTeX Version:1\nContent:\n');
  });

  it('appends BibTeX\'s log to the TeX log and surfaces its complaints', async () => {
    const blg = [
      'I couldn\'t open database file nosuch.bib',
      'Warning--I didn\'t find a database entry for "ghost"',
      'Illegal, another \\bibstyle command---line 5 of file main.aux',
    ].join('\n');
    const e = fakeEngine({ logs: ['clean'], blg });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': WITH_BIB }), opts());
    expect(r.log).toContain('---- BibTeX (main.blg) ----');
    expect(r.errors).toEqual(expect.arrayContaining([
      { line: 0, message: 'BibTeX could not open nosuch.bib.', type: 'error' },
      { line: 0, message: 'BibTeX: I didn\'t find a database entry for "ghost"', type: 'warning' },
      { line: 5, message: 'BibTeX: Illegal, another \\bibstyle command (main.aux)', type: 'error' },
    ]));
  });

  it('passes the engine\'s downloads back so the worker can cache them offline', async () => {
    const fetched = [{ name: 'amsmath.sty', data: new Uint8Array([1, 2]) }];
    const e = fakeEngine({ logs: ['clean'], fetched });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.fetched).toEqual(fetched);
  });

  it('parses the final pass\'s log with the supplied parser', async () => {
    const e = fakeEngine({ logs: ['first', 'second'] });
    const seen: string[] = [];
    await compileWithEngine(e.channel, request({ 'main.tex': WITH_BIB }), opts((l) => { seen.push(l); return []; }));
    expect(seen).toEqual(['second']);
  });

  it('forwards progress for each pass', async () => {
    const e = fakeEngine({ logs: ['LaTeX Warning: Label(s) may have changed.', 'clean'] });
    const messages: string[] = [];
    await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), { ...opts(), onProgress: (m) => messages.push(m) });
    expect(messages).toEqual([
      'Writing the project into the engine…', 'Running pdfLaTeX…', 'Running pdfLaTeX (pass 2)…',
    ]);
  });

  it('explains a missing package as a fixed subset, not a retryable failure', async () => {
    const e = fakeEngine({ logs: ['! LaTeX Error: File `fancy.sty\' not found.'], status: () => 1 });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }),
      opts(() => [{ line: 3, message: 'File `fancy.sty\' not found.', type: 'error' }]));
    expect(r.pdf).toBeNull();
    expect(r.errors[0].message).toMatch(/fancy\.sty is not among them/);
    expect(r.errors[0].message).toMatch(/desktop app/);
    expect(r.errors[0].line).toBe(3);
  });
});

describe('compileWithEngine — failures', () => {
  it('returns no PDF and an error when the engine fails without naming one', async () => {
    const e = fakeEngine({ logs: ['garbage'], status: () => 1 });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.pdf).toBeNull();
    expect(r.errors.filter((x) => x.type === 'error')).toHaveLength(1);
    expect(r.errors[0].message).toMatch(/status 1/);
  });

  it('does not add a second error when the log already has one', async () => {
    const e = fakeEngine({ logs: ['x'], status: () => 1 });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }),
      opts(() => [{ line: 2, message: 'Undefined control sequence.', type: 'error' }]));
    expect(r.errors).toEqual([{ line: 2, message: 'Undefined control sequence.', type: 'error' }]);
  });

  it('drops the PDF of an earlier pass when a later pass fails', async () => {
    const e = fakeEngine({ logs: ['LaTeX Warning: Label(s) may have changed.', 'x'], status: (p) => (p === 2 ? 1 : 0) });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.passes).toBe(2);
    expect(r.pdf).toBeNull();
  });

  it('reports a crash and asks for the engine to be replaced', async () => {
    const e = fakeEngine({ logs: ['x'], status: () => ENGINE_CRASHED });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.crashed).toBe(true);
    expect(r.pdf).toBeNull();
    expect(r.errors[0].message).toMatch(/crashed.*restarted/);
  });

  it('does not report a crash for an ordinary failure', async () => {
    const e = fakeEngine({ logs: ['x'], status: () => 1 });
    const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.crashed).toBe(false);
  });

  it('refuses a missing root file without touching the engine', async () => {
    const e = fakeEngine({ logs: ['x'] });
    const r = await compileWithEngine(e.channel, request({ 'other.tex': PLAIN }), opts());
    expect(r.errors[0].message).toBe('Root file not found: main.tex');
    expect(e.calls).toEqual([]);
  });

  it.each(['../evil.tex', '/abs.tex', 'C:/x.tex', 'a\\b.tex', 'a/../../b.tex'])(
    'refuses the unsafe project path %s',
    async (bad) => {
      const e = fakeEngine({ logs: ['x'] });
      const r = await compileWithEngine(e.channel, request({ 'main.tex': PLAIN, [bad]: 'x' }), opts());
      expect(r.pdf).toBeNull();
      expect(r.errors[0].message).toMatch(/unsafe path/);
      expect(e.calls).toEqual([]);
    },
  );

  it('says so plainly when the project needs Biber, and runs nothing', async () => {
    const e = fakeEngine({ logs: ['x'] });
    const r = await compileWithEngine(e.channel,
      request({ 'main.tex': '\\usepackage{biblatex}\\addbibresource{r.bib}' }), opts());
    expect(r.pdf).toBeNull();
    expect(r.errors[0].message).toMatch(/Biber/);
    expect(r.errors[0].message).toMatch(/backend=bibtex/);
    expect(e.calls).toEqual([]);
  });

  it('runs biblatex with backend=bibtex', async () => {
    const e = fakeEngine({ logs: ['clean'] });
    const r = await compileWithEngine(e.channel,
      request({ 'main.tex': '\\usepackage[backend=bibtex]{biblatex}\\addbibresource{r.bib}' }), opts());
    expect(r.pdf).not.toBeNull();
    expect(r.passes).toBe(3);
  });

  it('reports a project the engine could not take', async () => {
    const channel: EngineChannel = { call: async () => ({ result: 'failed', error: 'disk full' }) };
    const r = await compileWithEngine(channel, request({ 'main.tex': PLAIN }), opts());
    expect(r.errors[0].message).toBe('disk full');
  });
});

describe('detection helpers', () => {
  it('ignores commented-out commands but not escaped percent signs', () => {
    expect(hasBibliographyCommands('% \\bibliography{x}')).toBe(false);
    expect(hasBibliographyCommands('100\\% \\bibliography{x}')).toBe(true);
  });

  it('treats biblatex without a backend as biber, its default', () => {
    expect(detectBibBackend('\\usepackage{biblatex}')).toBe('biber');
    expect(detectBibBackend('\\usepackage[style=ieee]{biblatex}')).toBe('biber');
    expect(detectBibBackend('\\usepackage[backend=bibtex,style=ieee]{biblatex}')).toBe('bibtex');
    expect(detectBibBackend('\\usepackage{natbib}')).toBe('bibtex');
    expect(detectBibBackend('% \\usepackage{biblatex}')).toBe('bibtex');
  });

  it('bibtexDiagnostics ignores BibTeX\'s ordinary output', () => {
    expect(bibtexDiagnostics('This is BibTeX, Version 0.99d\nThe style file: plain.bst\n(There was 1 warning)')).toEqual([]);
  });
});
