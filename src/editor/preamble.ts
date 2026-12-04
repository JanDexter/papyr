/**
 * Reading and rewriting a LaTeX preamble.
 *
 * Every function here is pure — it takes source text and returns new source
 * text. Callers apply the result as a CodeMirror transaction so that Yjs,
 * the undo history and the autosave all observe an ordinary edit rather
 * than a wholesale document replacement.
 *
 * The parsing is deliberately regex-and-brace-matching rather than a real
 * TeX parser: it only has to understand the handful of preamble constructs
 * the settings UI exposes, and it must leave anything it does not recognise
 * completely untouched.
 */

// ---------------------------------------------------------------------------
// Paper geometry
// ---------------------------------------------------------------------------

/** Physical page dimensions in inches, keyed by the LaTeX documentclass
 * paper option. The keys are the paper choices the document-settings panel
 * offers.
 *
 * This table used to size the preview as well, through `paperPixelSize`.
 * That is gone (#84): a class option is not what decides the page. geometry,
 * landscape, beamer, a custom `paperwidth` and the TeX installation's own
 * default paper all do, and the option was read from whichever file was
 * open rather than the one compiled. The preview now takes each page's size
 * from the compiled PDF; see `components/latex/previewGeometry.ts`. */
export const PAPER_SIZES_IN: Record<string, { w: number; h: number }> = {
  letterpaper:    { w: 8.5,  h: 11 },
  legalpaper:     { w: 8.5,  h: 14 },
  executivepaper: { w: 7.25, h: 10.5 },
  a4paper:        { w: 8.27, h: 11.69 },  // 210 x 297 mm
  a5paper:        { w: 5.83, h: 8.27 },   // 148 x 210 mm
  b5paper:        { w: 6.93, h: 9.84 },   // 176 x 250 mm
};

export const DEFAULT_PAPER = 'letterpaper';

/** Mutually exclusive `\documentclass` option groups. Setting one member
 * clears the others, so a document never ends up `[a4paper,letterpaper]`. */
export const PAPER_OPTIONS = Object.keys(PAPER_SIZES_IN);
export const FONT_SIZE_OPTIONS = ['8pt', '9pt', '10pt', '11pt', '12pt', '14pt', '17pt', '20pt'];
export const COLUMN_OPTIONS = ['onecolumn', 'twocolumn'];
export const SIDE_OPTIONS = ['oneside', 'twoside'];

export const DOCUMENT_CLASSES = [
  { value: 'article', label: 'Article' },
  { value: 'report', label: 'Report' },
  { value: 'book', label: 'Book' },
  { value: 'letter', label: 'Letter' },
  { value: 'beamer', label: 'Presentation (beamer)' },
  { value: 'IEEEtran', label: 'IEEE conference/journal' },
  { value: 'acmart', label: 'ACM' },
];

/** The paper option named on the class, falling back to letterpaper when
 * there is none. This is what the source asks for, not necessarily the size
 * of the compiled page (see the note on PAPER_SIZES_IN). */
export function getPaperFormat(latexSource: string): string {
  const cls = parseDocumentClass(latexSource);
  const found = cls?.options.find(o => o in PAPER_SIZES_IN);
  return found ?? DEFAULT_PAPER;
}

// ---------------------------------------------------------------------------
// Brace matching
// ---------------------------------------------------------------------------

/**
 * Index just past the `}` matching the `{` at `openIdx`, or -1 if unbalanced.
 * Handles nesting and backslash-escaped braces, which a lazy `[^}]*` regex
 * gets wrong on something like `\author{Foo \textbf{Bar}}`.
 */
export function findBalanced(src: string, openIdx: number): number {
  if (src[openIdx] !== '{') return -1;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; } // skip the escaped character
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Offset of `\begin{document}`, or the source length when absent — the
 * boundary every preamble edit has to stay above. */
export function preambleEnd(src: string): number {
  const idx = src.search(/\\begin\s*\{document\}/);
  return idx === -1 ? src.length : idx;
}

// ---------------------------------------------------------------------------
// \documentclass
// ---------------------------------------------------------------------------

export interface DocumentClass {
  name: string;
  options: string[];
  /** Offsets of the whole `\documentclass[...]{...}` span. */
  from: number;
  to: number;
}

export function parseDocumentClass(src: string): DocumentClass | null {
  const m = /\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/.exec(src);
  if (!m) return null;
  return {
    name: m[2].trim(),
    options: (m[1] ?? '').split(',').map(o => o.trim()).filter(Boolean),
    from: m.index,
    to: m.index + m[0].length,
  };
}

function renderDocumentClass(name: string, options: string[]): string {
  const opts = options.length ? `[${options.join(',')}]` : '';
  return `\\documentclass${opts}{${name}}`;
}

export function setDocumentClass(src: string, name: string): string {
  const cls = parseDocumentClass(src);
  if (!cls) return src;
  return src.slice(0, cls.from) + renderDocumentClass(name, cls.options) + src.slice(cls.to);
}

/**
 * Sets one option from a mutually exclusive group, clearing the group's
 * other members. Pass `null` to clear the group without setting anything.
 */
export function setDocumentClassOption(src: string, value: string | null, group: string[]): string {
  const cls = parseDocumentClass(src);
  if (!cls) return src;
  const kept = cls.options.filter(o => !group.includes(o));
  const next = value === null ? kept : [...kept, value];
  if (next.join(',') === cls.options.join(',')) return src; // no-op
  return src.slice(0, cls.from) + renderDocumentClass(cls.name, next) + src.slice(cls.to);
}

/** The member of `group` currently set, if any. */
export function getDocumentClassOption(src: string, group: string[]): string | null {
  const cls = parseDocumentClass(src);
  return cls?.options.find(o => group.includes(o)) ?? null;
}

// ---------------------------------------------------------------------------
// \usepackage
// ---------------------------------------------------------------------------

interface PackageUse {
  options: string;
  from: number;
  to: number;
  /** True when the declaration loads this package and nothing else, i.e.
   * it is safe to rewrite or delete the whole line. */
  isSole: boolean;
}

/**
 * Finds `\usepackage[...]{name}`, including the multi-package form
 * `\usepackage{amsmath,amssymb}`. Only searches the preamble.
 */
function findPackage(src: string, name: string): PackageUse | null {
  const limit = preambleEnd(src);
  const re = /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m.index >= limit) break;
    const names = m[2].split(',').map(n => n.trim());
    if (names.includes(name)) {
      return {
        options: m[1] ?? '',
        from: m.index,
        to: m.index + m[0].length,
        isSole: names.length === 1,
      };
    }
  }
  return null;
}

export function hasPackage(src: string, name: string): boolean {
  return findPackage(src, name) !== null;
}

export function getPackageOptions(src: string, name: string): string | null {
  return findPackage(src, name)?.options ?? null;
}

/**
 * Guarantees the preamble loads `name`, with `options` if given. Idempotent:
 * calling it twice never produces a duplicate `\usepackage` line, and
 * changing the options rewrites the existing line in place.
 *
 * A shared line like `\usepackage{amsmath,amssymb}` is left alone when the
 * options differ — re-splitting it could reorder loads the document depends
 * on, and silently reordering a preamble is worse than declining the edit.
 */
export function ensurePackage(src: string, name: string, options?: string): string {
  const existing = findPackage(src, name);
  if (existing) {
    if (options === undefined || existing.options === options) return src;
    if (!existing.isSole) return src;
    const opts = options ? `[${options}]` : '';
    return src.slice(0, existing.from) + `\\usepackage${opts}{${name}}` + src.slice(existing.to);
  }

  const opts = options ? `[${options}]` : '';
  return insertIntoPreamble(src, `\\usepackage${opts}{${name}}`);
}

export function removePackage(src: string, name: string): string {
  const existing = findPackage(src, name);
  if (!existing || !existing.isSole) return src;
  // Take the trailing newline with it so removal does not leave a blank gap.
  let to = existing.to;
  if (src[to] === '\n') to++;
  return src.slice(0, existing.from) + src.slice(to);
}

/**
 * Inserts a preamble line after the last `\usepackage`, or failing that
 * after `\documentclass`, so package loads stay grouped and ordered.
 */
function insertIntoPreamble(src: string, line: string): string {
  const limit = preambleEnd(src);
  const re = /\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/g;
  let last: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m.index >= limit) break;
    last = m;
  }

  let at: number;
  if (last) {
    at = last.index + last[0].length;
  } else {
    const cls = parseDocumentClass(src);
    if (cls && cls.to <= limit) {
      at = cls.to;
    } else {
      // No class and no packages — put it at the very top rather than risk
      // dropping it below \begin{document}.
      return `${line}\n${src}`;
    }
  }
  return `${src.slice(0, at)}\n${line}${src.slice(at)}`;
}

// ---------------------------------------------------------------------------
// Title block fields
// ---------------------------------------------------------------------------

export type TitleField = 'title' | 'author' | 'date';

function findField(src: string, field: TitleField): { open: number; close: number } | null {
  const re = new RegExp(`\\\\${field}\\s*\\{`);
  const m = re.exec(src);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = findBalanced(src, open);
  return close === -1 ? null : { open, close };
}

export function getField(src: string, field: TitleField): string | null {
  const at = findField(src, field);
  return at ? src.slice(at.open + 1, at.close - 1) : null;
}

/**
 * Sets `\title{...}` / `\author{...}` / `\date{...}`, adding the command to
 * the preamble when it is not there yet.
 */
export function setField(src: string, field: TitleField, value: string): string {
  const at = findField(src, field);
  if (at) return src.slice(0, at.open + 1) + value + src.slice(at.close - 1);
  return insertIntoPreamble(src, `\\${field}{${value}}`);
}

// ---------------------------------------------------------------------------
// Derived settings built on the primitives above
// ---------------------------------------------------------------------------

export type LineSpacing = 'single' | 'onehalf' | 'double';

const SPACING_COMMANDS: Record<LineSpacing, string> = {
  single: '\\singlespacing',
  onehalf: '\\onehalfspacing',
  double: '\\doublespacing',
};

export function getLineSpacing(src: string): LineSpacing {
  const preamble = src.slice(0, preambleEnd(src));
  for (const key of Object.keys(SPACING_COMMANDS) as LineSpacing[]) {
    if (preamble.includes(SPACING_COMMANDS[key])) return key;
  }
  return 'single';
}

export function setLineSpacing(src: string, spacing: LineSpacing): string {
  let out = src;
  // Drop whichever spacing command is in force before adding the new one,
  // so toggling between them never stacks two.
  for (const cmd of Object.values(SPACING_COMMANDS)) {
    out = out.replace(new RegExp(`\\n?\\${cmd}(?![a-zA-Z])`, 'g'), '');
  }
  out = ensurePackage(out, 'setspace');
  return insertIntoPreamble(out, SPACING_COMMANDS[spacing]);
}

/** Uniform page margin as a geometry option value, e.g. `1in`. Null when
 * the document does not set one. */
export function getMargin(src: string): string | null {
  const opts = getPackageOptions(src, 'geometry');
  if (!opts) return null;
  const m = /(?:^|,)\s*margin\s*=\s*([^,\]]+)/.exec(opts);
  return m ? m[1].trim() : null;
}

export function setMargin(src: string, margin: string): string {
  const opts = getPackageOptions(src, 'geometry');
  if (opts === null) return ensurePackage(src, 'geometry', `margin=${margin}`);
  const next = /(?:^|,)\s*margin\s*=/.test(opts)
    ? opts.replace(/((?:^|,)\s*margin\s*=\s*)[^,\]]+/, `$1${margin}`)
    : `${opts},margin=${margin}`;
  return ensurePackage(src, 'geometry', next);
}
