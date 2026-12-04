import { describe, it, expect, afterEach } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  applySourceEdit, editSource, wrapSelection, insertText, insertBlock,
  setSectionLevel, currentSectionLevel, wrapInEnvironment,
  collectLabels, buildTable, buildFigure,
} from '../../editor/commands';
import { setField, setMargin } from '../../editor/preamble';

let view: EditorView;

afterEach(() => view?.destroy());

function mount(doc: string, cursor?: number): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: cursor === undefined ? undefined : { anchor: cursor },
    }),
    parent,
  });
  return view;
}

/** The change spec a callback dispatches, so a test can assert how much of
 * the document an edit actually touched. */
function changedSpan(v: EditorView, run: () => void): { from: number; to: number; inserted: number } | null {
  let result: { from: number; to: number; inserted: number } | null = null;
  const original = v.dispatch.bind(v);
  v.dispatch = ((spec: TransactionSpec) => {
    const ch = spec.changes as { from: number; to: number; insert: string } | undefined;
    if (ch) result = { from: ch.from, to: ch.to, inserted: ch.insert.length };
    original(spec);
  }) as EditorView['dispatch'];
  try {
    run();
  } finally {
    v.dispatch = original;
  }
  return result;
}

describe('applySourceEdit', () => {
  it('produces the requested document', () => {
    const v = mount('hello world');
    applySourceEdit(v, 'hello brave world');
    expect(v.state.doc.toString()).toBe('hello brave world');
  });

  it('dispatches nothing when the text is unchanged', () => {
    const v = mount('unchanged');
    let dispatched = 0;
    const original = v.dispatch.bind(v);
    // @ts-expect-error — counting wrapper
    v.dispatch = (...args) => { dispatched++; return original(...args); };
    applySourceEdit(v, 'unchanged');
    expect(dispatched).toBe(0);
  });

  it('touches only the changed span, not the whole document', () => {
    // This is the property collaboration depends on: replacing the entire
    // document would make Yjs delete and reinsert every character, wiping
    // out a collaborator's concurrent edit elsewhere in the file.
    const doc = 'A'.repeat(500) + 'MIDDLE' + 'B'.repeat(500);
    const v = mount(doc);

    const span = changedSpan(v, () => applySourceEdit(v, doc.replace('MIDDLE', 'CENTRE')));

    // MIDDLE and CENTRE share a trailing "E", so the suffix scan trims it
    // and the change narrows to MIDDL → CENTR: 5 characters out of 1006.
    expect(span).toEqual({ from: 500, to: 505, inserted: 5 });
    expect(v.state.doc.toString()).toContain('CENTRE');
  });

  it('handles pure insertion and pure deletion', () => {
    const v = mount('abcd');
    applySourceEdit(v, 'abXcd');
    expect(v.state.doc.toString()).toBe('abXcd');
    applySourceEdit(v, 'ad');
    expect(v.state.doc.toString()).toBe('ad');
  });

  it('handles a document emptied and refilled', () => {
    const v = mount('something');
    applySourceEdit(v, '');
    expect(v.state.doc.toString()).toBe('');
    applySourceEdit(v, 'new');
    expect(v.state.doc.toString()).toBe('new');
  });

  it('applies a preamble rewrite as a small edit', () => {
    const doc = '\\documentclass{article}\n\\begin{document}\n' + 'body '.repeat(200) + '\n\\end{document}';
    const v = mount(doc);
    const span = changedSpan(v, () => editSource(v, src => setMargin(src, '1in')));
    expect(span).not.toBeNull();
    // The body is ~1000 chars; the edit should be a fraction of that.
    expect(span!.inserted).toBeLessThan(60);
    expect(v.state.doc.toString()).toContain('\\usepackage[margin=1in]{geometry}');
    expect(v.state.doc.toString()).toContain('body body');
  });

  it('round-trips a title change through the preamble helpers', () => {
    const v = mount('\\documentclass{article}\n\\title{Old}\n\\begin{document}\n\\end{document}');
    editSource(v, src => setField(src, 'title', 'New Title'));
    expect(v.state.doc.toString()).toContain('\\title{New Title}');
  });
});

describe('wrapSelection', () => {
  it('wraps the selection and keeps it selected', () => {
    const v = mount('hello world');
    v.dispatch({ selection: { anchor: 0, head: 5 } });
    wrapSelection(v, '\\textbf{', '}');
    expect(v.state.doc.toString()).toBe('\\textbf{hello} world');
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe('hello');
  });

  it('places the cursor inside the braces when nothing is selected', () => {
    const v = mount('', 0);
    wrapSelection(v, '\\textit{', '}');
    expect(v.state.doc.toString()).toBe('\\textit{}');
    expect(v.state.selection.main.head).toBe(8);
  });
});

describe('insertText', () => {
  it('honours an explicit cursor offset', () => {
    const v = mount('', 0);
    insertText(v, '\\href{https://}{link text}', 7);
    expect(v.state.doc.toString()).toBe('\\href{https://}{link text}');
    expect(v.state.selection.main.head).toBe(7);
  });

  it('replaces the selection', () => {
    const v = mount('keep DROP keep');
    v.dispatch({ selection: { anchor: 5, head: 9 } });
    insertText(v, 'NEW');
    expect(v.state.doc.toString()).toBe('keep NEW keep');
  });
});

describe('insertBlock', () => {
  it('starts the block on its own line', () => {
    const v = mount('some text', 4);
    insertBlock(v, '\\newpage');
    expect(v.state.doc.toString()).toBe('some text\n\\newpage\n');
  });
});

describe('section levels', () => {
  it('promotes a plain line to a heading', () => {
    const v = mount('Introduction', 3);
    setSectionLevel(v, 'section');
    expect(v.state.doc.toString()).toBe('\\section{Introduction}');
    expect(currentSectionLevel(v)).toBe('section');
  });

  it('retitles in place rather than nesting heading commands', () => {
    const v = mount('\\section{Introduction}', 12);
    setSectionLevel(v, 'subsection');
    expect(v.state.doc.toString()).toBe('\\subsection{Introduction}');
    expect(v.state.doc.toString()).not.toContain('\\section{\\');
  });

  it('demotes a heading back to body text', () => {
    const v = mount('\\subsection{Notes}', 14);
    setSectionLevel(v, null);
    expect(v.state.doc.toString()).toBe('Notes');
    expect(currentSectionLevel(v)).toBeNull();
  });

  it('leaves other lines alone', () => {
    const v = mount('first\nsecond\nthird', 7);
    setSectionLevel(v, 'section');
    expect(v.state.doc.toString()).toBe('first\n\\section{second}\nthird');
  });
});

describe('wrapInEnvironment', () => {
  it('turns selected lines into list items', () => {
    const v = mount('apples\nbananas');
    v.dispatch({ selection: { anchor: 0, head: 14 } });
    wrapInEnvironment(v, 'itemize', true);
    expect(v.state.doc.toString()).toBe(
      '\\begin{itemize}\n  \\item apples\n  \\item bananas\n\\end{itemize}',
    );
  });

  it('indents without adding items for non-list environments', () => {
    const v = mount('quoted text', 0);
    wrapInEnvironment(v, 'quote');
    expect(v.state.doc.toString()).toBe('\\begin{quote}\n  quoted text\n\\end{quote}');
  });
});

describe('collectLabels', () => {
  it('finds labels in order, without duplicates', () => {
    const doc = '\\label{sec:a} text \\label{fig:b} more \\label{sec:a}';
    expect(collectLabels(doc)).toEqual(['sec:a', 'fig:b']);
  });

  it('returns nothing for a document with no labels', () => {
    expect(collectLabels('plain text')).toEqual([]);
  });
});

describe('builders', () => {
  it('builds a table with the requested shape', () => {
    const table = buildTable(3, 2);
    expect(table).toContain('\\begin{tabular}{|l|l|}');
    expect(table).toContain('Header 1 & Header 2');
    // One header row plus rows-1 body rows.
    expect(table.match(/\\\\/g)).toHaveLength(3);
  });

  it('builds a figure referencing the given path', () => {
    expect(buildFigure('plot.png')).toContain('\\includegraphics[width=0.8\\textwidth]{plot.png}');
  });
});
