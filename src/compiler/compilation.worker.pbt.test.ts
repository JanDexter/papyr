/**
 * Property-Based Tests for Compilation Worker detection logic.
 *
 * Property 11: Multi-pass compilation for bibliography documents
 * For any document source containing `\bibliography`, `\addbibresource`, or
 * `\printbibliography` commands, the compilation pipeline SHALL execute the
 * multi-pass sequence (pdflatex → bibtex/biber → pdflatex → pdflatex).
 *
 * **Validates: Requirements 7.1, 7.2**
 *
 * Property 13: Bibliography backend detection
 * For any document using the `biblatex` package, if the `backend=biber` option
 * is specified, the compilation pipeline SHALL select the biber-equivalent
 * processor; otherwise it SHALL default to the bibtex-equivalent processor.
 *
 * **Validates: Requirements 7.6**
 */

import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

// The real functions, not copies: these used to mirror the worker's code
// in this file, so the tests could pass while the worker did something else (#35).
import { hasBibliographyCommands, detectBibBackend } from './texEngine';

// ---------------------------------------------------------------------------
// Shared Arbitraries
// ---------------------------------------------------------------------------

/**
 * Arbitrary for safe TeX content that does NOT contain bibliography commands.
 * Uses known-safe LaTeX snippets to avoid accidentally generating trigger patterns.
 */
const safeTexContent = fc
  .array(
    fc.constantFrom(
      'Hello world.',
      '\\section{Introduction}',
      '\\begin{document}',
      '\\end{document}',
      '\\documentclass{article}',
      '\\usepackage{amsmath}',
      '\\usepackage{graphicx}',
      '\\input{chapter1}',
      '\\include{appendix}',
      '\\cite{knuth1984}',
      '\\ref{fig:example}',
      '\\label{sec:intro}',
      '\\textbf{bold text}',
      '\\emph{italic text}',
      '% This is a comment',
      'Some plain text content here.',
      '\\begin{equation}',
      '\\end{equation}',
      '\\item First item',
      '\\begin{itemize}',
      '\\end{itemize}',
      '\\newcommand{\\mycommand}{value}',
      '\\tableofcontents',
      '\\listoffigures',
    ),
    { minLength: 1, maxLength: 10 },
  )
  .map((parts) => parts.join('\n'));

// ---------------------------------------------------------------------------
// Arbitraries for Property 11: Multi-pass bibliography detection
// ---------------------------------------------------------------------------

/**
 * Arbitrary for bibliography commands — the key patterns that should trigger
 * multi-pass compilation.
 */
const bibCommandArb = fc.oneof(
  // \bibliography{...} with optional whitespace before brace
  fc.tuple(
    fc.constantFrom('', ' ', '  ', '\t'),
    fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/),
  ).map(([ws, refName]) => `\\bibliography${ws}{${refName}}`),

  // \addbibresource{...} with optional whitespace before brace
  fc.tuple(
    fc.constantFrom('', ' ', '  ', '\t'),
    fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}\.bib$/),
  ).map(([ws, refFile]) => `\\addbibresource${ws}{${refFile}}`),

  // \printbibliography (standalone, no braces required)
  fc.constant('\\printbibliography'),
);

/**
 * Arbitrary for a document WITH bibliography commands.
 */
const docWithBibArb = fc
  .tuple(safeTexContent, bibCommandArb, safeTexContent)
  .map(([pre, cmd, post]) => `${pre}\n${cmd}\n${post}`);

/**
 * Arbitrary for a document WITHOUT bibliography commands.
 */
const docWithoutBibArb = safeTexContent.filter(
  (s) =>
    !s.includes('\\bibliography') &&
    !s.includes('\\addbibresource') &&
    !s.includes('\\printbibliography'),
);

// ---------------------------------------------------------------------------
// Arbitraries for Property 13: Bibliography backend detection
// ---------------------------------------------------------------------------

/**
 * Arbitrary for a simple biblatex option key=value pair (not backend).
 */
const arbNonBiberOption = fc.constantFrom(
  'style=numeric',
  'style=alphabetic',
  'style=authoryear',
  'sorting=nyt',
  'sorting=nty',
  'sorting=none',
  'maxnames=3',
  'minnames=1',
  'citestyle=ieee',
  'bibstyle=numeric',
  'natbib=true',
  'hyperref=true',
  'doi=false',
  'isbn=false',
  'url=false',
);

/**
 * Arbitrary for optional whitespace (spaces only, 0-3).
 */
const arbOptionalSpaces = fc.integer({ min: 0, max: 3 }).map((n) => ' '.repeat(n));

/**
 * Arbitrary for a list of non-biber biblatex options (0–4 options).
 */
const arbNonBiberOptionsList = fc
  .array(arbNonBiberOption, { minLength: 0, maxLength: 4 })
  .filter((arr) => new Set(arr).size === arr.length);

/**
 * Arbitrary for surrounding document text.
 */
const arbDocumentText = fc
  .array(
    fc.constantFrom(
      '\\documentclass{article}\n',
      '\\begin{document}\n',
      '\\end{document}\n',
      'Hello world.\n',
      '\\section{Introduction}\n',
      'Some text here.\n',
      '\\cite{knuth1984}\n',
      '% A comment line\n',
      '\\usepackage{graphicx}\n',
      '\\usepackage{amsmath}\n',
      '\\usepackage[margin=1in]{geometry}\n',
    ),
    { minLength: 0, maxLength: 5 },
  )
  .map((lines) => lines.join(''));

// ============================================================================
// Property 11: Multi-pass compilation for bibliography documents
// ============================================================================

describe('Property 11: Multi-pass compilation for bibliography documents', () => {
  /**
   * **Validates: Requirements 7.1, 7.2**
   *
   * Any document containing a bibliography command should be detected
   * as needing multi-pass compilation.
   */
  it('documents with bibliography commands trigger multi-pass (hasBibliographyCommands returns true)', () => {
    fc.assert(
      fc.property(docWithBibArb, (texSource) => {
        expect(hasBibliographyCommands(texSource)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.1, 7.2**
   *
   * Any document WITHOUT bibliography commands should NOT trigger
   * multi-pass compilation.
   */
  it('documents without bibliography commands do not trigger multi-pass (hasBibliographyCommands returns false)', () => {
    fc.assert(
      fc.property(docWithoutBibArb, (texSource) => {
        expect(hasBibliographyCommands(texSource)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.1, 7.2**
   *
   * The detection should work regardless of where in the document
   * the bibliography command appears (beginning, middle, end).
   */
  it('detects bibliography commands at any position in the document', () => {
    const positionedDocArb = fc
      .tuple(
        fc.constantFrom('beginning', 'middle', 'end') as fc.Arbitrary<'beginning' | 'middle' | 'end'>,
        bibCommandArb,
        safeTexContent,
        safeTexContent,
      )
      .map(([position, cmd, part1, part2]) => {
        switch (position) {
          case 'beginning':
            return `${cmd}\n${part1}\n${part2}`;
          case 'middle':
            return `${part1}\n${cmd}\n${part2}`;
          case 'end':
            return `${part1}\n${part2}\n${cmd}`;
        }
      });

    fc.assert(
      fc.property(positionedDocArb, (texSource) => {
        expect(hasBibliographyCommands(texSource)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.1, 7.2**
   *
   * Multiple bibliography commands in one document should still trigger
   * multi-pass (no double-counting issues, no false negatives).
   */
  it('documents with multiple bibliography commands still trigger multi-pass', () => {
    const multiCmdArb = fc
      .tuple(
        fc.array(bibCommandArb, { minLength: 2, maxLength: 5 }),
        safeTexContent,
      )
      .map(([cmds, content]) => `${content}\n${cmds.join('\n')}`);

    fc.assert(
      fc.property(multiCmdArb, (texSource) => {
        expect(hasBibliographyCommands(texSource)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.1, 7.2**
   *
   * The bare word "bibliography" in text (without backslash) should not
   * trigger multi-pass detection.
   */
  it('bare word "bibliography" without backslash does not trigger multi-pass', () => {
    const noBibArb = fc
      .tuple(
        safeTexContent,
        fc.constantFrom(
          'This is about bibliography management.',
          'The bibliography section is important.',
          'See the bibliography for references.',
          'addbibresource is a command.',
          'printbibliography renders citations.',
        ),
      )
      .map(([content, text]) => `${content}\n${text}`)
      .filter(
        (s) =>
          !s.includes('\\bibliography') &&
          !s.includes('\\addbibresource') &&
          !s.includes('\\printbibliography'),
      );

    fc.assert(
      fc.property(noBibArb, (texSource) => {
        expect(hasBibliographyCommands(texSource)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

// ============================================================================
// Property 13: Bibliography backend detection
// ============================================================================

describe('Property 13: Bibliography backend detection', () => {
  /**
   * **Validates: Requirements 7.6**
   *
   * For any document containing `\usepackage[...backend=biber...]{biblatex}`,
   * detectBibBackend SHALL return 'biber'.
   */
  it('returns biber when backend=biber is present in biblatex options', () => {
    const biberDocArb = fc
      .tuple(
        arbNonBiberOptionsList,
        arbNonBiberOptionsList,
        arbOptionalSpaces,
        arbDocumentText,
        arbDocumentText,
      )
      .map(([optsBefore, optsAfter, spaces, docBefore, docAfter]) => {
        const backendOpt = `backend${spaces}=${spaces}biber`;
        const allOpts = [...optsBefore, backendOpt, ...optsAfter].filter(Boolean);
        const optStr = allOpts.join(', ');
        return `${docBefore}\\usepackage[${optStr}]{biblatex}\n${docAfter}`;
      });

    fc.assert(
      fc.property(biberDocArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('biber');
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   *
   * For any document containing `\usepackage[...]{biblatex}` WITHOUT a
   * backend option, detectBibBackend SHALL return 'biber': that is
   * biblatex's own default, and the browser engine cannot run Biber, so
   * guessing 'bibtex' would build a PDF with every citation missing (#35).
   */
  it('returns biber when biblatex is used without a backend option (its default)', () => {
    const bibtexDocArb = fc
      .tuple(
        arbNonBiberOptionsList,
        arbDocumentText,
        arbDocumentText,
      )
      .map(([opts, docBefore, docAfter]) => {
        if (opts.length === 0) {
          return `${docBefore}\\usepackage{biblatex}\n${docAfter}`;
        }
        const optStr = opts.join(', ');
        return `${docBefore}\\usepackage[${optStr}]{biblatex}\n${docAfter}`;
      });

    fc.assert(
      fc.property(bibtexDocArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('biber');
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   *
   * For any document that does NOT contain `\usepackage{biblatex}` at all,
   * detectBibBackend SHALL return 'bibtex' (the default).
   */
  it('returns bibtex when biblatex is not used at all', () => {
    const noBiblatexDocArb = fc
      .array(
        fc.constantFrom(
          '\\documentclass{article}\n',
          '\\usepackage{graphicx}\n',
          '\\usepackage{amsmath}\n',
          '\\usepackage[margin=1in]{geometry}\n',
          '\\usepackage[backend=biber]{natbib}\n',
          '\\usepackage{hyperref}\n',
          '\\begin{document}\n',
          'Hello world.\n',
          '\\end{document}\n',
        ),
        { minLength: 1, maxLength: 8 },
      )
      .map((lines) => lines.join(''));

    fc.assert(
      fc.property(noBiblatexDocArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('bibtex');
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   *
   * For any document containing `\usepackage[backend=bibtex]{biblatex}`,
   * detectBibBackend SHALL return 'bibtex' (explicit bibtex backend).
   */
  it('returns bibtex when backend=bibtex is explicitly specified', () => {
    const explicitBibtexDocArb = fc
      .tuple(
        arbNonBiberOptionsList,
        arbNonBiberOptionsList,
        arbDocumentText,
      )
      .map(([optsBefore, optsAfter, docText]) => {
        const allOpts = [...optsBefore, 'backend=bibtex', ...optsAfter].filter(Boolean);
        const optStr = allOpts.join(', ');
        return `${docText}\\usepackage[${optStr}]{biblatex}\n`;
      });

    fc.assert(
      fc.property(explicitBibtexDocArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('bibtex');
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   *
   * For any document with `\usepackage[...]{biblatex}` including various
   * whitespace around the command, backend detection still works correctly.
   */
  it('handles variable whitespace between \\usepackage and brackets', () => {
    const whitespaceBiberDocArb = fc
      .tuple(
        fc.integer({ min: 0, max: 3 }).map((n) => ' '.repeat(n)),
        fc.integer({ min: 0, max: 2 }).map((n) => ' '.repeat(n)),
        arbNonBiberOptionsList,
        arbDocumentText,
      )
      .map(([spAfterCmd, spAfterBracket, otherOpts, docText]) => {
        const allOpts = [...otherOpts, 'backend=biber'].filter(Boolean);
        const optStr = allOpts.join(', ');
        return `${docText}\\usepackage${spAfterCmd}[${optStr}]${spAfterBracket}{biblatex}\n`;
      });

    fc.assert(
      fc.property(whitespaceBiberDocArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('biber');
      }),
      { numRuns: 100 },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   *
   * Empty or arbitrary strings that don't contain \usepackage patterns
   * should always return 'bibtex' (the default).
   */
  it('returns bibtex for random strings without usepackage patterns', () => {
    const safeStringArb = fc
      .string({ minLength: 0, maxLength: 200 })
      .filter((s) => !s.includes('\\usepackage'));

    fc.assert(
      fc.property(safeStringArb, (doc) => {
        expect(detectBibBackend(doc)).toBe('bibtex');
      }),
      { numRuns: 100 },
    );
  });
});
