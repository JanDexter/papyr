/**
 * Unit tests for the Compilation Worker's exported logic.
 *
 * Since the Worker uses `self.onmessage` and cannot be directly imported
 * as a module in tests, we test the key detection functions by extracting
 * them into testable form. For the actual Worker integration, these would
 * be tested via a Worker instance in an integration test environment.
 *
 * This file tests:
 * - Bibliography command detection
 * - Bibliography backend detection (biber vs bibtex)
 * - Multi-pass orchestration logic
 */

import { describe, it, expect } from 'vitest';

// The real functions, not copies: these used to mirror the worker's code
// in this file, so the tests could pass while the worker did something else (#35).
import { hasBibliographyCommands, detectBibBackend } from './texEngine';

// ---------------------------------------------------------------------------
// Tests: Bibliography detection
// ---------------------------------------------------------------------------

describe('hasBibliographyCommands', () => {
  it('detects \\bibliography{} command', () => {
    const source = String.raw`
\documentclass{article}
\begin{document}
\cite{knuth1984}
\bibliography{refs}
\end{document}
`;
    expect(hasBibliographyCommands(source)).toBe(true);
  });

  it('detects \\addbibresource{} command', () => {
    const source = String.raw`
\documentclass{article}
\usepackage{biblatex}
\addbibresource{references.bib}
\begin{document}
Hello
\end{document}
`;
    expect(hasBibliographyCommands(source)).toBe(true);
  });

  it('detects \\printbibliography command', () => {
    const source = String.raw`
\documentclass{article}
\usepackage{biblatex}
\addbibresource{refs.bib}
\begin{document}
\cite{key1}
\printbibliography
\end{document}
`;
    expect(hasBibliographyCommands(source)).toBe(true);
  });

  it('returns false when no bibliography commands present', () => {
    const source = String.raw`
\documentclass{article}
\begin{document}
Hello, world!
\end{document}
`;
    expect(hasBibliographyCommands(source)).toBe(false);
  });

  it('returns false for empty source', () => {
    expect(hasBibliographyCommands('')).toBe(false);
  });

  it('detects \\bibliography with spaces before brace', () => {
    const source = String.raw`\bibliography  {refs}`;
    expect(hasBibliographyCommands(source)).toBe(true);
  });

  it('does not false-positive on comments containing bibliography commands', () => {
    // A commented-out \bibliography must not start a BibTeX pass (#35).
    const source = String.raw`% \bibliography{refs}`;
    expect(hasBibliographyCommands(source)).toBe(false);
  });

  it('still sees a command after an escaped percent sign', () => {
    const source = String.raw`50\% done \bibliography{refs}`;
    expect(hasBibliographyCommands(source)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tests: Backend detection
// ---------------------------------------------------------------------------

describe('detectBibBackend', () => {
  it('returns biber when backend=biber is specified', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[backend=biber]{biblatex}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('biber');
  });

  it('returns bibtex when backend=bibtex is specified', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[backend=bibtex]{biblatex}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('bibtex');
  });

  it('returns biber when no backend option is specified (biblatex default)', () => {
    const source = String.raw`
\documentclass{article}
\usepackage{biblatex}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('biber');
  });

  it('returns bibtex when biblatex is not used', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[backend=biber]{natbib}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('bibtex');
  });

  it('handles backend=biber with other options', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[style=numeric, backend=biber, sorting=nyt]{biblatex}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('biber');
  });

  it('handles spaces around = in backend option', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[backend = biber]{biblatex}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('biber');
  });

  it('returns bibtex for empty source', () => {
    expect(detectBibBackend('')).toBe('bibtex');
  });

  it('handles biblatex among multiple packages', () => {
    const source = String.raw`
\documentclass{article}
\usepackage[backend=biber]{biblatex}
\usepackage{graphicx}
\begin{document}
\end{document}
`;
    expect(detectBibBackend(source)).toBe('biber');
  });
});
