/**
 * CodeMirror editing commands shared by the toolbar, the document settings
 * panel and the visual-mode widgets.
 *
 * Everything goes through `view.dispatch`, never through a direct document
 * replacement, so the collaborative binding sees ordinary user edits and
 * the undo history stays coherent.
 */
import type { EditorView } from '@codemirror/view';

/**
 * Applies a whole-source rewrite as the smallest change that produces it.
 *
 * The preamble helpers are pure string→string functions, so the naive way to
 * apply one is to replace the entire document. That would be catastrophic
 * under collaboration: Yjs would see every character deleted and reinserted,
 * so concurrent edits elsewhere in the file would be clobbered and every
 * remote cursor would jump to the top. Trimming the common prefix and suffix
 * reduces a preamble tweak to a change of a few characters, which merges
 * cleanly.
 */
export function applySourceEdit(view: EditorView, next: string): void {
  const current = view.state.doc.toString();
  if (current === next) return;

  let start = 0;
  const maxStart = Math.min(current.length, next.length);
  while (start < maxStart && current[start] === next[start]) start++;

  let endOld = current.length;
  let endNew = next.length;
  while (endOld > start && endNew > start && current[endOld - 1] === next[endNew - 1]) {
    endOld--;
    endNew--;
  }

  view.dispatch({
    changes: { from: start, to: endOld, insert: next.slice(start, endNew) },
  });
}

/** Rewrites the document with `fn`, applied as a minimal change. */
export function editSource(view: EditorView, fn: (src: string) => string): void {
  applySourceEdit(view, fn(view.state.doc.toString()));
}

/**
 * Wraps the selection in `prefix`/`suffix`. With nothing selected, inserts
 * the pair and places the cursor between them so the user can type straight
 * into it.
 */
export function wrapSelection(view: EditorView, prefix: string, suffix: string): void {
  const { from, to } = view.state.selection.main;
  const text = view.state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: `${prefix}${text}${suffix}` },
    selection: text
      ? { anchor: from + prefix.length, head: from + prefix.length + text.length }
      : { anchor: from + prefix.length },
  });
  view.focus();
}

/**
 * Inserts text at the cursor. `cursorOffset` positions the caret relative to
 * the start of the inserted text; it defaults to the end.
 */
export function insertText(view: EditorView, text: string, cursorOffset?: number): void {
  const { from, to } = view.state.selection.main;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + (cursorOffset ?? text.length) },
  });
  view.focus();
}

/** Inserts `text` on its own line, adding blank-line padding around it. */
export function insertBlock(view: EditorView, text: string, cursorOffset?: number): void {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const atLineStart = from === line.from;
  const lead = atLineStart ? '' : '\n';
  const body = `${lead}${text}\n`;
  view.dispatch({
    changes: { from: line.to, to: line.to, insert: body },
    selection: { anchor: line.to + lead.length + (cursorOffset ?? text.length) },
  });
  view.focus();
}

export type SectionLevel = 'section' | 'subsection' | 'subsubsection' | 'paragraph';

const SECTION_RE = /^\s*\\(section|subsection|subsubsection|paragraph)\*?\s*\{([\s\S]*?)\}\s*$/;

/**
 * Turns the current line into a heading at `level`, or back into body text
 * when `level` is null. Re-running with a different level retitles in place
 * rather than nesting one heading command inside another.
 */
export function setSectionLevel(view: EditorView, level: SectionLevel | null): void {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const existing = SECTION_RE.exec(line.text);
  const title = existing ? existing[2] : line.text.trim();
  const next = level === null ? title : `\\${level}{${title}}`;

  view.dispatch({
    changes: { from: line.from, to: line.to, insert: next },
    // Park the caret inside the braces so the title is immediately editable.
    selection: { anchor: line.from + (level === null ? next.length : next.length - 1) },
  });
  view.focus();
}

/** The heading level of the line the cursor is on, if it is a heading. */
export function currentSectionLevel(view: EditorView): SectionLevel | null {
  const { from } = view.state.selection.main;
  const m = SECTION_RE.exec(view.state.doc.lineAt(from).text);
  return m ? (m[1] as SectionLevel) : null;
}

/**
 * Wraps the selected lines in a LaTeX environment. Each selected line
 * becomes an `\item` for list environments; other environments keep the
 * lines as-is.
 */
export function wrapInEnvironment(view: EditorView, name: string, asList = false): void {
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from);
  const endLine = view.state.doc.lineAt(to);
  const body = view.state.sliceDoc(startLine.from, endLine.to);

  const lines = body.split('\n');
  const inner = asList
    ? lines.map(l => `  \\item ${l.trim()}`.trimEnd()).join('\n')
    : lines.map(l => `  ${l}`.trimEnd()).join('\n');

  const replacement = `\\begin{${name}}\n${inner}\n\\end{${name}}`;
  view.dispatch({
    changes: { from: startLine.from, to: endLine.to, insert: replacement },
    selection: { anchor: startLine.from + replacement.length },
  });
  view.focus();
}

/** Every `\label{...}` in the document, for cross-reference pickers. */
export function collectLabels(doc: string): string[] {
  const labels: string[] = [];
  for (const m of doc.matchAll(/\\label\s*\{([^}]+)\}/g)) {
    const key = m[1].trim();
    if (key && !labels.includes(key)) labels.push(key);
  }
  return labels;
}

/** Builds a `tabular` environment skeleton with the given shape. */
export function buildTable(rows: number, cols: number): string {
  const spec = 'l'.repeat(cols).split('').join('|');
  const header = Array.from({ length: cols }, (_, i) => `Header ${i + 1}`).join(' & ');
  const bodyRow = Array.from({ length: cols }, () => ' ').join('& ');
  const bodyRows = Array.from({ length: Math.max(0, rows - 1) }, () => `    ${bodyRow}\\\\`).join('\n');
  return [
    '\\begin{table}[h]',
    '  \\centering',
    `  \\begin{tabular}{|${spec}|}`,
    '    \\hline',
    `    ${header} \\\\`,
    '    \\hline',
    bodyRows,
    '    \\hline',
    '  \\end{tabular}',
    '  \\caption{Caption}',
    '  \\label{tab:my_table}',
    '\\end{table}',
  ].filter(Boolean).join('\n');
}

/** Builds a centred `figure` environment referencing `path`. */
export function buildFigure(path: string): string {
  return [
    '\\begin{figure}[h]',
    '  \\centering',
    `  \\includegraphics[width=0.8\\textwidth]{${path}}`,
    '  \\caption{Caption}',
    '  \\label{fig:my_figure}',
    '\\end{figure}',
  ].join('\n');
}
