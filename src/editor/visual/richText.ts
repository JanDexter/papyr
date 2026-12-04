/**
 * Visual ("rich text") mode for the LaTeX editor.
 *
 * This is a decoration layer over the ordinary .tex buffer, not a second
 * document model. Markup is hidden and its argument styled in place, so:
 *
 *   - the buffer stays plain LaTeX, byte for byte;
 *   - the Yjs binding, undo history, autosave and compiler are untouched;
 *   - toggling modes is a compartment reconfigure, never a document rewrite;
 *   - there is no lossy round-trip, because nothing is ever converted.
 *
 * The one rule that makes this usable: a construct reveals its own source
 * whenever the selection touches it, so the text under the cursor is always
 * editable as the LaTeX it really is.
 */
import {
  Decoration, EditorView, ViewPlugin, WidgetType,
  type DecorationSet, type ViewUpdate,
} from '@codemirror/view';
import {
  RangeSetBuilder, StateField,
  type EditorState, type Extension, type Range,
} from '@codemirror/state';
import katex from 'katex';
import { useAppStore } from '../../store/useAppStore';
import { findBalanced } from '../preamble';

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

/** Renders a math span with KaTeX. Falls back to the raw source, marked as
 * an error, when the formula doesn't parse — never throws into the plugin. */
class MathWidget extends WidgetType {
  constructor(readonly source: string, readonly display: boolean) { super(); }

  eq(other: MathWidget) {
    return other.source === this.source && other.display === this.display;
  }

  toDOM() {
    const span = document.createElement('span');
    span.className = `cm-rt-math${this.display ? ' cm-rt-math-display' : ''}`;
    try {
      katex.render(this.source, span, {
        displayMode: this.display,
        throwOnError: false,
        output: 'html',
      });
    } catch {
      span.textContent = this.source;
      span.classList.add('cm-rt-math-error');
    }
    return span;
  }

  ignoreEvent() { return false; }
}

/** A citation rendered as a chip showing author and year when the key is in
 * the library, and the bare key when it isn't. */
class CiteWidget extends WidgetType {
  constructor(readonly keys: string) { super(); }

  eq(other: CiteWidget) { return other.keys === this.keys; }

  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-rt-chip cm-rt-cite';
    const citations = useAppStore.getState().citations;
    const labels = this.keys.split(',').map(raw => {
      const key = raw.trim();
      const hit = citations.find(c => c.bibtexKey === key);
      if (!hit) return key;
      const author = (hit.author || '').split(/\s+and\s+|,/)[0].trim();
      return hit.year ? `${author || key}, ${hit.year}` : (author || key);
    });
    span.textContent = labels.join('; ');
    span.title = `\\cite{${this.keys}}`;
    return span;
  }
}

/** `\ref` / `\label` shown as a small tag. */
class RefWidget extends WidgetType {
  constructor(readonly kind: 'ref' | 'label', readonly key: string) { super(); }

  eq(other: RefWidget) { return other.kind === this.kind && other.key === this.key; }

  toDOM() {
    const span = document.createElement('span');
    span.className = `cm-rt-chip cm-rt-${this.kind}`;
    span.textContent = this.kind === 'label' ? `⚓ ${this.key}` : `→ ${this.key}`;
    span.title = `\\${this.kind}{${this.key}}`;
    return span;
  }
}

/** Bullet standing in for `\item`. */
class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-rt-bullet';
    span.textContent = '•';
    return span;
  }
}

/** The chip an environment's `\begin`/`\end` line collapses to. */
class EnvWidget extends WidgetType {
  constructor(readonly name: string, readonly closing: boolean) { super(); }

  eq(other: EnvWidget) { return other.name === this.name && other.closing === this.closing; }

  toDOM() {
    const span = document.createElement('span');
    span.className = `cm-rt-env${this.closing ? ' cm-rt-env-end' : ''}`;
    span.textContent = this.closing ? `end ${this.name}` : this.name;
    return span;
  }
}

/** Stands in for the whole collapsed preamble. */
class PreambleWidget extends WidgetType {
  constructor(readonly documentClass: string) { super(); }

  eq(other: PreambleWidget) { return other.documentClass === this.documentClass; }

  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-rt-preamble';
    span.textContent = `⚙ Document preamble — ${this.documentClass}`;
    span.title = 'Click to edit the preamble source, or use Format in the toolbar';
    return span;
  }

  ignoreEvent() { return false; }
}

// ---------------------------------------------------------------------------
// Decoration marks
// ---------------------------------------------------------------------------

const HIDE = Decoration.replace({});

const HEADING_MARKS: Record<string, Decoration> = {
  section: Decoration.mark({ class: 'cm-rt-h1' }),
  subsection: Decoration.mark({ class: 'cm-rt-h2' }),
  subsubsection: Decoration.mark({ class: 'cm-rt-h3' }),
  paragraph: Decoration.mark({ class: 'cm-rt-h4' }),
};

const INLINE_MARKS: Record<string, Decoration> = {
  textbf: Decoration.mark({ class: 'cm-rt-bold' }),
  textit: Decoration.mark({ class: 'cm-rt-italic' }),
  emph: Decoration.mark({ class: 'cm-rt-italic' }),
  underline: Decoration.mark({ class: 'cm-rt-underline' }),
  texttt: Decoration.mark({ class: 'cm-rt-mono' }),
  textsc: Decoration.mark({ class: 'cm-rt-smallcaps' }),
};

const COMMENT_MARK = Decoration.mark({ class: 'cm-rt-comment' });

const HEADING_RE = /^(\s*)\\(section|subsection|subsubsection|paragraph)\*?\s*\{/;
const INLINE_RE = /\\(textbf|textit|emph|underline|texttt|textsc)\s*\{/g;
const CITE_RE = /\\cite[tp]?\s*\{([^}]*)\}/g;
const REF_RE = /\\(ref|eqref|label)\s*\{([^}]*)\}/g;
const ITEM_RE = /^(\s*)\\item\s?/;
const ENV_RE = /^\s*\\(begin|end)\s*\{([^}]*)\}(?:\[[^\]]*\])?\s*$/;
const INLINE_MATH_RE = /(?<!\\)\$([^$\n]+?)(?<!\\)\$/g;

/** Environments whose body is prose the user should see styled, so only the
 * delimiter lines collapse to a chip. Everything else (tabular, verbatim,
 * tikz…) is left entirely as source. */
const PROSE_ENVS = new Set([
  'itemize', 'enumerate', 'description', 'quote', 'quotation',
  'abstract', 'center', 'flushleft', 'flushright',
]);

/** Math environments rendered as a single block. */
const MATH_ENVS = new Set(['equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline']);

// ---------------------------------------------------------------------------
// Decoration building
// ---------------------------------------------------------------------------

interface Ctx {
  /** Selection ranges, used to decide what to reveal. */
  touches: (from: number, to: number) => boolean;
}

/**
 * A construct reveals its source when the selection intersects it. The
 * comparison is inclusive at both ends so that a caret resting immediately
 * after a construct still reveals it — otherwise you cannot backspace into
 * one without it flickering.
 */
function makeTouchTest(ranges: readonly { from: number; to: number }[]) {
  return (from: number, to: number) =>
    ranges.some(r => r.to >= from && r.from <= to);
}

function decorateLine(
  doc: string, lineFrom: number, lineText: string, ctx: Ctx, out: Range<Decoration>[],
): void {
  // --- Comments: everything from an unescaped % to end of line ---
  const commentAt = findComment(lineText);
  const scanLimit = commentAt === -1 ? lineText.length : commentAt;
  if (commentAt !== -1) {
    out.push(COMMENT_MARK.range(lineFrom + commentAt, lineFrom + lineText.length));
  }

  // --- Headings ---
  const heading = HEADING_RE.exec(lineText);
  if (heading) {
    const openEnd = heading[0].length;                    // through the '{'
    const close = findBalanced(doc, lineFrom + openEnd - 1);
    if (close !== -1) {
      const contentFrom = lineFrom + openEnd;
      const contentTo = close - 1;
      if (!ctx.touches(lineFrom, close)) {
        out.push(HIDE.range(lineFrom + heading[1].length, contentFrom));
        out.push(HIDE.range(contentTo, close));
      }
      out.push(HEADING_MARKS[heading[2]].range(contentFrom, contentTo));
      return; // the heading owns the line
    }
  }

  // --- \item bullets ---
  const item = ITEM_RE.exec(lineText);
  if (item) {
    const from = lineFrom + item[1].length;
    const to = lineFrom + item[0].length;
    if (!ctx.touches(from, to)) {
      out.push(Decoration.replace({ widget: new BulletWidget() }).range(from, to));
    }
  }

  // --- Inline commands with a balanced argument ---
  INLINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_RE.exec(lineText)) !== null) {
    if (m.index >= scanLimit) break;
    const openBrace = lineFrom + m.index + m[0].length - 1;
    const close = findBalanced(doc, openBrace);
    if (close === -1) continue;
    const cmdFrom = lineFrom + m.index;
    if (!ctx.touches(cmdFrom, close)) {
      out.push(HIDE.range(cmdFrom, openBrace + 1));
      out.push(HIDE.range(close - 1, close));
    }
    if (close - 1 > openBrace + 1) {
      out.push(INLINE_MARKS[m[1]].range(openBrace + 1, close - 1));
    }
  }

  // --- Citations ---
  CITE_RE.lastIndex = 0;
  while ((m = CITE_RE.exec(lineText)) !== null) {
    if (m.index >= scanLimit) break;
    const from = lineFrom + m.index;
    const to = from + m[0].length;
    if (ctx.touches(from, to)) continue;
    out.push(Decoration.replace({ widget: new CiteWidget(m[1]) }).range(from, to));
  }

  // --- Refs and labels ---
  REF_RE.lastIndex = 0;
  while ((m = REF_RE.exec(lineText)) !== null) {
    if (m.index >= scanLimit) break;
    const from = lineFrom + m.index;
    const to = from + m[0].length;
    if (ctx.touches(from, to)) continue;
    const kind = m[1] === 'label' ? 'label' : 'ref';
    out.push(Decoration.replace({ widget: new RefWidget(kind, m[2]) }).range(from, to));
  }

  // --- Inline math ---
  INLINE_MATH_RE.lastIndex = 0;
  while ((m = INLINE_MATH_RE.exec(lineText)) !== null) {
    if (m.index >= scanLimit) break;
    const from = lineFrom + m.index;
    const to = from + m[0].length;
    if (ctx.touches(from, to)) continue;
    out.push(Decoration.replace({ widget: new MathWidget(m[1], false) }).range(from, to));
  }
}

/** Index of the comment marker on a line, or -1. `\%` is a literal percent. */
function findComment(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '%') return i;
  }
  return -1;
}

/** Sorts and packs decorations. They're produced per construct rather than
 * in document order, and RangeSetBuilder requires sorted input. */
function pack(out: Range<Decoration>[]): DecorationSet {
  out.sort((a, b) => a.from - b.from || a.to - b.to || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of out) builder.add(r.from, r.to, r.value);
  return builder.finish();
}

/** Offset of `\begin{document}`, or -1. */
function bodyStartOf(doc: string): number {
  return doc.search(/\\begin\s*\{document\}/);
}

/** True when the preamble is currently collapsed behind its widget. */
function preambleCollapsed(bodyStart: number, ctx: Ctx): boolean {
  return bodyStart > 0 && !ctx.touches(0, bodyStart);
}

/**
 * Block-level decorations: the collapsed preamble and display-math
 * environments.
 *
 * These live in a StateField rather than the ViewPlugin because CodeMirror
 * refuses block decorations from plugins — a block decoration changes line
 * heights, so it has to be known before the viewport is measured. That also
 * means this scans the whole document rather than the visible ranges; the
 * constructs it looks for are few and the scan is a plain string search.
 */
function buildBlockDecorations(state: EditorState): DecorationSet {
  const doc = state.doc.toString();
  const ctx: Ctx = { touches: makeTouchTest(state.selection.ranges) };
  const out: Range<Decoration>[] = [];

  const bodyStart = bodyStartOf(doc);
  if (preambleCollapsed(bodyStart, ctx)) {
    const clsMatch = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(doc.slice(0, bodyStart));
    const lastLine = state.doc.lineAt(Math.max(0, bodyStart - 1));
    if (lastLine.to > 0) {
      out.push(Decoration.replace({
        widget: new PreambleWidget(clsMatch ? clsMatch[1] : 'document'),
        block: true,
      }).range(0, lastLine.to));
    }
  }

  // Display math environments, collapsed to a single rendered block.
  for (const m of doc.matchAll(/\\begin\s*\{(equation\*?|align\*?|gather\*?|multline)\}/g)) {
    const name = m[1];
    if (!MATH_ENVS.has(name)) continue;
    const openLine = state.doc.lineAt(m.index!);
    if (preambleCollapsed(bodyStart, ctx) && openLine.to < bodyStart) continue;
    const endIdx = doc.indexOf(`\\end{${name}}`, m.index! + m[0].length);
    if (endIdx === -1) continue;
    const endLine = state.doc.lineAt(endIdx);
    if (ctx.touches(openLine.from, endLine.to)) continue;
    const body = doc.slice(m.index! + m[0].length, endIdx).trim();
    out.push(Decoration.replace({
      widget: new MathWidget(body, true),
      block: true,
    }).range(openLine.from, endLine.to));
  }

  return pack(out);
}

/** Inline decorations, built over the visible ranges only. */
function buildInlineDecorations(view: EditorView): DecorationSet {
  const doc = view.state.doc.toString();
  const ctx: Ctx = { touches: makeTouchTest(view.state.selection.ranges) };
  const out: Range<Decoration>[] = [];
  const bodyStart = bodyStartOf(doc);
  const hidePreamble = preambleCollapsed(bodyStart, ctx);

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);

      // Lines inside the collapsed preamble are already covered by the
      // block widget; decorating them again would overlap it.
      if (hidePreamble && line.to < bodyStart) {
        pos = line.to + 1;
        continue;
      }

      const env = ENV_RE.exec(line.text);
      if (env) {
        const name = env[2];
        if (MATH_ENVS.has(name)) {
          // Owned by the block field above.
          pos = line.to + 1;
          continue;
        }
        if (PROSE_ENVS.has(name) && !ctx.touches(line.from, line.to)) {
          out.push(Decoration.replace({
            widget: new EnvWidget(name, env[1] === 'end'),
          }).range(line.from, line.to));
          pos = line.to + 1;
          continue;
        }
      }

      decorateLine(doc, line.from, line.text, ctx, out);
      pos = line.to + 1;
    }
  }

  return pack(out);
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/** Block decorations. Recomputed on selection change as well as edits,
 * because moving the caret into a construct is what reveals its source. */
const blockDecorations = StateField.define<DecorationSet>({
  create: state => buildBlockDecorations(state),
  update(value, tr) {
    if (!tr.docChanged && !tr.selection) return value;
    return buildBlockDecorations(tr.state);
  },
  provide: f => EditorView.decorations.from(f),
});

const richTextPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }

    update(update: ViewUpdate) {
      // Selection matters as much as the document here: moving the caret is
      // what reveals and re-hides a construct's source.
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  {
    decorations: v => v.decorations,
    // Hidden markup should be skipped by cursor motion rather than stepped
    // through one invisible character at a time.
    provide: plugin => EditorView.atomicRanges.of(
      view => view.plugin(plugin)?.decorations ?? Decoration.none,
    ),
  },
);

/** The full visual-mode extension: decorations plus paper-like typography. */
export function richTextMode(): Extension {
  return [blockDecorations, richTextPlugin, richTextTheme];
}

const richTextTheme = EditorView.theme({
  '.cm-content': {
    fontFamily: 'var(--font-body)',
    fontSize: '15px',
    lineHeight: '1.75',
  },
  '.cm-rt-h1': { fontFamily: 'var(--font-headline)', fontSize: '1.5em', fontWeight: '700' },
  '.cm-rt-h2': { fontFamily: 'var(--font-headline)', fontSize: '1.25em', fontWeight: '700' },
  '.cm-rt-h3': { fontFamily: 'var(--font-headline)', fontSize: '1.1em', fontWeight: '600' },
  '.cm-rt-h4': { fontFamily: 'var(--font-headline)', fontSize: '1em', fontWeight: '600', fontStyle: 'italic' },
  '.cm-rt-bold': { fontWeight: '700' },
  '.cm-rt-italic': { fontStyle: 'italic' },
  '.cm-rt-underline': { textDecoration: 'underline' },
  '.cm-rt-mono': { fontFamily: 'var(--font-mono)', fontSize: '0.92em' },
  '.cm-rt-smallcaps': { fontVariant: 'small-caps' },
  '.cm-rt-comment': { opacity: '0.45', fontStyle: 'italic' },
  '.cm-rt-bullet': { display: 'inline-block', width: '1.2em', color: 'var(--primary)' },
});
