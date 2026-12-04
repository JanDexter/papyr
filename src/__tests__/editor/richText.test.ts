import { describe, it, expect, afterEach } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { richTextMode } from '../../editor/visual/richText';

let view: EditorView;

afterEach(() => view?.destroy());

function mount(doc: string, cursor = 0): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [richTextMode()],
    }),
    parent,
  });
  return view;
}

/** Decoration ranges the plugin currently produces, as [from, to] pairs. */
function decoratedRanges(v: EditorView): [number, number][] {
  const out: [number, number][] = [];
  for (const set of v.state.facet(EditorView.decorations)) {
    const value = typeof set === 'function' ? set(v) : set;
    const iter = value.iter();
    while (iter.value) {
      out.push([iter.from, iter.to]);
      iter.next();
    }
  }
  return out;
}

function isDecorated(v: EditorView, from: number, to: number): boolean {
  return decoratedRanges(v).some(([f, t]) => f === from && t === to);
}

const BODY = '\\documentclass{article}\n\\begin{document}\n';

describe('visual mode', () => {
  it('mounts without throwing on a realistic document', () => {
    const doc = BODY + [
      '\\section{Introduction}',
      'Some \\textbf{bold} and \\textit{italic} text with $E = mc^2$.',
      '\\begin{itemize}',
      '  \\item First',
      '  \\item Second',
      '\\end{itemize}',
      'See \\cite{knuth1984} and \\ref{fig:one}. % a comment',
      '\\begin{equation}',
      '  a^2 + b^2 = c^2',
      '\\end{equation}',
      '\\end{document}',
    ].join('\n');

    expect(() => mount(doc, doc.length - 1)).not.toThrow();
    expect(decoratedRanges(view).length).toBeGreaterThan(0);
  });

  it('leaves the document text completely unmodified', () => {
    // The whole point of the overlay approach: visual mode is a rendering
    // choice, so the buffer must stay byte-identical LaTeX.
    const doc = BODY + '\\section{Title}\nBody \\textbf{bold}.\n\\end{document}';
    const v = mount(doc, doc.length - 1);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it('hides heading markup when the cursor is elsewhere', () => {
    const doc = BODY + '\\section{Intro}\ntail';
    const headingStart = doc.indexOf('\\section');
    const v = mount(doc, doc.length); // cursor on the last line

    // '\section{' is hidden, and so is the closing brace.
    expect(isDecorated(v, headingStart, headingStart + '\\section{'.length)).toBe(true);
  });

  it('reveals a construct when the selection touches it', () => {
    const doc = BODY + '\\section{Intro}\ntail';
    const headingStart = doc.indexOf('\\section');
    const v = mount(doc, headingStart + 10); // cursor inside the title

    expect(isDecorated(v, headingStart, headingStart + '\\section{'.length)).toBe(false);
  });

  it('re-hides once the selection moves away again', () => {
    const doc = BODY + '\\section{Intro}\ntail';
    const headingStart = doc.indexOf('\\section');
    const v = mount(doc, headingStart + 10);
    expect(isDecorated(v, headingStart, headingStart + '\\section{'.length)).toBe(false);

    v.dispatch({ selection: { anchor: doc.length } });
    expect(isDecorated(v, headingStart, headingStart + '\\section{'.length)).toBe(true);
  });

  it('replaces a citation with a chip', () => {
    const doc = BODY + 'Text \\cite{knuth1984} more.';
    const citeAt = doc.indexOf('\\cite');
    const v = mount(doc, 0);
    expect(isDecorated(v, citeAt, citeAt + '\\cite{knuth1984}'.length)).toBe(true);
  });

  it('renders inline math through KaTeX without throwing', () => {
    const doc = BODY + 'Mass energy $E = mc^2$ here.';
    const v = mount(doc, 0);
    expect(v.dom.querySelector('.cm-rt-math')).not.toBeNull();
  });

  it('survives malformed math rather than crashing the editor', () => {
    const doc = BODY + 'Broken $\\frac{1}{$ math.';
    expect(() => mount(doc, 0)).not.toThrow();
  });

  it('leaves unbalanced markup alone', () => {
    const doc = BODY + '\\textbf{unclosed and more text';
    expect(() => mount(doc, 0)).not.toThrow();
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('does not treat an escaped percent as a comment', () => {
    const doc = BODY + '100\\% coverage';
    const v = mount(doc, 0);
    const pct = doc.indexOf('\\%');
    // A comment mark would run from the % to end of line; assert none starts
    // at the escaped percent.
    expect(decoratedRanges(v).some(([f]) => f === pct + 1)).toBe(false);
  });

  it('collapses the preamble behind a single widget', () => {
    const doc = [
      '\\documentclass[11pt]{article}',
      '\\usepackage{amsmath}',
      '\\begin{document}',
      'Body text.',
      '\\end{document}',
    ].join('\n');
    const bodyStart = doc.indexOf('\\begin{document}');
    const v = mount(doc, doc.length); // cursor in the body

    // Everything above \begin{document} is replaced by one block widget.
    expect(isDecorated(v, 0, bodyStart - 1)).toBe(true);
    expect(v.dom.querySelector('.cm-rt-preamble')).not.toBeNull();
  });

  it('reveals the preamble when the cursor moves into it', () => {
    const doc = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nBody.\n\\end{document}';
    const bodyStart = doc.indexOf('\\begin{document}');
    const v = mount(doc, doc.length);
    expect(isDecorated(v, 0, bodyStart - 1)).toBe(true);

    v.dispatch({ selection: { anchor: 5 } });
    expect(isDecorated(v, 0, bodyStart - 1)).toBe(false);
    expect(v.dom.querySelector('.cm-rt-preamble')).toBeNull();
  });

  it('renders a display-math environment as one block', () => {
    const doc = BODY + '\\begin{equation}\n  a^2 + b^2 = c^2\n\\end{equation}\ntail';
    const eqStart = doc.indexOf('\\begin{equation}');
    const eqEnd = doc.indexOf('\\end{equation}') + '\\end{equation}'.length;
    const v = mount(doc, doc.length);

    expect(isDecorated(v, eqStart, eqEnd)).toBe(true);
    expect(v.dom.querySelector('.cm-rt-math-display')).not.toBeNull();
  });

  it('leaves a document with no \\begin{document} alone', () => {
    const doc = '\\section{Fragment}\nJust a fragment.';
    expect(() => mount(doc, doc.length)).not.toThrow();
    expect(view.dom.querySelector('.cm-rt-preamble')).toBeNull();
  });

  it('keeps working after an edit', () => {
    const doc = BODY + '\\section{One}\n';
    const v = mount(doc, doc.length);
    v.dispatch({ changes: { from: v.state.doc.length, insert: '\\section{Two}\n' } });
    expect(() => decoratedRanges(v)).not.toThrow();
    expect(v.state.doc.toString()).toContain('\\section{Two}');
  });
});
