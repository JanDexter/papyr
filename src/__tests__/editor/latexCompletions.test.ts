import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { fireEvent, render, screen } from '@testing-library/react';
import { createLatexCompletionSource } from '../../editor/latexCompletions';
import { DocumentOutline } from '../../components/latex/DocumentOutline';
import { useAppStore } from '../../store/useAppStore';

function completeAt(doc: string, pos: number, bib: string) {
  const state = EditorState.create({ doc });
  const ctx = new CompletionContext(state, pos, false);
  const source = createLatexCompletionSource({
    getBibSource: () => bib,
    getDocumentSource: () => doc,
  });
  return source(ctx);
}

const SAMPLE_BIB = `@article{vaswani2017,
  author = {Vaswani, Ashish},
  title  = {Attention Is All You Need},
  year   = {2017}
}

@inproceedings{devlin2019,
  author = {Devlin, Jacob},
  title  = {BERT},
  year   = {2019}
}`;

describe('latexCompletions', () => {
  beforeEach(() => {
    useAppStore.setState({
      citations: [
        {
          id: 'c1',
          docId: 'd1',
          highlightId: '',
          bibtexKey: 'store2025',
          author: 'Store Author',
          title: 'Stored Citation',
          year: 2025,
          format: 'bibtex',
          rawBibtex: '',
          createdAt: '',
        },
      ],
    });
  });

  it('completes citation keys inside \\cite{...} from references.bib and store citations', () => {
    const doc = 'As shown previously \\cite{vas';
    const result = completeAt(doc, doc.length, SAMPLE_BIB);
    expect(result).not.toBeNull();
    expect(doc.slice(result!.from)).toBe('vas');
    const labels = result!.options.map(o => o.label);
    expect(labels).toContain('vaswani2017');
    expect(labels).toContain('devlin2019');
    expect(labels).toContain('store2025');
  });

  it('supports multi-key comma-separated completions in \\cite{a, b}', () => {
    const doc = 'See \\citep{vaswani2017, dev';
    const result = completeAt(doc, doc.length, SAMPLE_BIB);
    expect(result).not.toBeNull();
    expect(doc.slice(result!.from)).toBe('dev');
    expect(result!.options.some(o => o.label === 'devlin2019')).toBe(true);
  });

  it('completes document labels inside \\ref{...} and \\eqref{...}', () => {
    const doc = `\\documentclass{article}
\\begin{document}
\\section{Methods}\\label{sec:methods}
\\begin{equation}\\label{eq:loss}
  x = 1
\\end{equation}
See \\ref{sec`;
    const result = completeAt(doc, doc.length, '');
    expect(result).not.toBeNull();
    expect(doc.slice(result!.from)).toBe('sec');
    const labels = result!.options.map(o => o.label);
    expect(labels).toContain('sec:methods');
    expect(labels).toContain('eq:loss');
  });

  it('keeps backslash LaTeX command completions', () => {
    const doc = '\\sec';
    const result = completeAt(doc, doc.length, SAMPLE_BIB);
    expect(result).not.toBeNull();
    expect(doc.slice(result!.from)).toBe('\\sec');
    expect(result!.options.some(o => o.label === '\\section{}')).toBe(true);
  });
});

describe('DocumentOutline', () => {
  it('renders sections parsed by papyr-core and jumps editor to section line on click', () => {
    const source = `\\documentclass{article}
\\begin{document}
\\section{Introduction}
Hello
\\subsection{Background}
World
\\end{document}`;

    const dispatch = vi.fn();
    const focus = vi.fn();
    const fakeView = {
      state: {
        doc: {
          lines: 7,
          line: (n: number) => ({ from: n * 10 }),
        },
      },
      dispatch,
      focus,
    } as never;

    render(createElement(DocumentOutline, { source, getView: () => fakeView }));

    expect(screen.getByText('Sections (2)')).toBeInTheDocument();
    const bgBtn = screen.getByRole('button', { name: /Background/ });
    fireEvent.click(bgBtn);

    expect(dispatch).toHaveBeenCalledWith({
      selection: { anchor: 50 },
      scrollIntoView: true,
    });
    expect(focus).toHaveBeenCalled();
  });
});
