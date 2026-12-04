import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { parseLog } from './index';

/**
 * Log-parsing behaviour, asserted from the TypeScript side.
 *
 * The parser itself is Rust and has its own suite in `papyr-core`. This file
 * exists for two reasons the Rust tests cannot serve:
 *
 *   1. It proves the WebAssembly bridge works — that values cross the
 *      boundary in the shape the app expects, not merely that the Rust
 *      function is correct.
 *   2. It preserves the cases from the `TexLogParser` suite this replaced,
 *      so removing that implementation did not remove its coverage.
 *
 * Before `LogParser.ts` was deleted, a temporary equivalence test ran both
 * implementations over these fixtures plus ~1,200 generated inputs and
 * compared outputs directly. It found exactly one difference, documented
 * below under "package warnings".
 */

describe('parseLog — bridge', () => {
  it('returns the shape the CompileError interface declares', () => {
    const [entry] = parseLog('./main.tex:42: Undefined control sequence.');
    expect(Object.keys(entry).sort()).toEqual(['line', 'message', 'type']);
  });

  it('returns a real array, not a wasm handle', () => {
    expect(Array.isArray(parseLog('! Boom.\n'))).toBe(true);
  });
});

describe('parseLog — errors', () => {
  it('returns nothing for empty input', () => {
    expect(parseLog('')).toEqual([]);
  });

  it('ignores ordinary log chatter', () => {
    const log = 'This is pdfTeX, Version 3.141592653\n'
      + '(./main.tex\nLaTeX2e <2023-11-01>\n'
      + 'Output written on main.pdf (1 page, 12345 bytes).\n';
    expect(parseLog(log)).toEqual([]);
  });

  it('reads a bang error and its l.N continuation', () => {
    const [entry] = parseLog('! Undefined control sequence.\nl.13 \\badcommand\n');
    expect(entry.line).toBe(13);
    expect(entry.type).toBe('error');
    expect(entry.message).toContain('Undefined control sequence.');
  });

  it('appends context from the l.N line', () => {
    const [entry] = parseLog('! Undefined control sequence.\nl.13 \\badcommand\n');
    expect(entry.message).toContain('\\badcommand');
  });

  it('reads a bang error with no line reference', () => {
    const [entry] = parseLog('! Emergency stop.\n');
    expect(entry.line).toBe(0);
    expect(entry.type).toBe('error');
  });

  it('skips the fatal-error summary', () => {
    // It restates errors already reported; listing it again pads the panel.
    expect(parseLog('! ==> Fatal error occurred, no output PDF file produced!\n')).toEqual([]);
  });

  it('reads a file:line header', () => {
    const [entry] = parseLog('./main.tex:42: Undefined control sequence.\n');
    expect(entry).toEqual({
      line: 42,
      message: 'Undefined control sequence.',
      type: 'error',
    });
  });

  it('reads a Windows path, whose drive letter carries a colon', () => {
    const [entry] = parseLog('C:\\Users\\a\\main.tex:7: Missing $ inserted.\n');
    expect(entry.line).toBe(7);
    expect(entry.message).toBe('Missing $ inserted.');
  });

  it('reads several errors from one log', () => {
    const entries = parseLog('! First problem.\nl.5 x\n! Second problem.\nl.9 y\n');
    expect(entries).toHaveLength(2);
    expect(entries.map(e => e.line)).toEqual([5, 9]);
  });
});

describe('parseLog — warnings', () => {
  it('reads a LaTeX warning with its input line', () => {
    const [entry] = parseLog("LaTeX Warning: Reference `fig:a' undefined on input line 12.\n");
    expect(entry.type).toBe('warning');
    expect(entry.line).toBe(12);
  });

  it('joins an indented continuation line', () => {
    const [entry] = parseLog(
      'LaTeX Warning: There were undefined references\n  on input line 30.\n',
    );
    expect(entry.line).toBe(30);
    expect(entry.message).toContain('undefined references');
  });

  it('does not join an unindented following line', () => {
    const [entry] = parseLog('LaTeX Warning: Something happened\nNot a continuation.\n');
    expect(entry.message).not.toContain('Not a continuation');
  });

  it('reads a package warning', () => {
    const [entry] = parseLog('Package hyperref Warning: Token not allowed on input line 9.\n');
    expect(entry.type).toBe('warning');
    expect(entry.line).toBe(9);
  });

  it('shortens an undefined citation', () => {
    const [entry] = parseLog(
      "LaTeX Warning: Citation `knuth1984' on page 1 undefined on input line 5.\n",
    );
    expect(entry.message).toBe("Citation 'knuth1984' undefined");
    expect(entry.line).toBe(5);
  });

  it('shortens an undefined citation in a package warning too', () => {
    /**
     * The only behaviour difference from the TypeScript parser this replaced.
     *
     * That one applied the shortening solely to `LaTeX Warning:` lines, so
     * the identical problem rendered two different ways depending on which
     * part of LaTeX reported it. natbib is the most common source of
     * undefined-citation warnings and reports them as package warnings,
     * which made the noisy form the common one.
     */
    const [entry] = parseLog("Package natbib Warning: Citation `x' undefined on input line 9.\n");
    expect(entry.message).toBe("Citation 'x' undefined");
    expect(entry.line).toBe(9);
  });
});

describe('parseLog — ordering', () => {
  it('lists errors before warnings, each by line', () => {
    const log = 'LaTeX Warning: Late warning on input line 90.\n'
      + './main.tex:50: Second error.\n'
      + './main.tex:10: First error.\n'
      + 'LaTeX Warning: Early warning on input line 20.\n';

    const entries = parseLog(log);
    expect(entries.map(e => e.type)).toEqual(['error', 'error', 'warning', 'warning']);
    expect(entries.map(e => e.line)).toEqual([10, 50, 20, 90]);
  });
});

describe('parseLog — properties', () => {
  it('never throws on arbitrary input', () => {
    // Most of a real log is prose the parser must not react to, and a crash
    // here would take the whole compile with it.
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 400 }), input => {
        expect(() => parseLog(input)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });

  it('always reports a non-negative line', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), input => {
        expect(parseLog(input).every(e => e.line >= 0)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('recovers the line number from any generated file:line header', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9_-]{0,20}$/),
        fc.integer({ min: 1, max: 99999 }),
        (name, line) => {
          const [entry] = parseLog(`./${name}.tex:${line}: Something went wrong.\n`);
          expect(entry.line).toBe(line);
        },
      ),
      { numRuns: 200 },
    );
  });
});
