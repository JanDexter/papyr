import { describe, it, expect } from 'vitest';
import {
  getPaperFormat, findBalanced, preambleEnd,
  parseDocumentClass, setDocumentClass, setDocumentClassOption, getDocumentClassOption,
  ensurePackage, removePackage, hasPackage, getPackageOptions,
  getField, setField,
  getLineSpacing, setLineSpacing, getMargin, setMargin,
  PAPER_OPTIONS, FONT_SIZE_OPTIONS, COLUMN_OPTIONS,
} from '../../editor/preamble';

const DOC = `\\documentclass[11pt,a4paper]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath}

\\title{Untitled Title}
\\author{Author Name}
\\date{\\today}

\\begin{document}
\\maketitle
\\end{document}`;

describe('paper geometry', () => {
  it('reads the paper size out of the class options', () => {
    expect(getPaperFormat(DOC)).toBe('a4paper');
  });

  it('falls back to letterpaper when no size is named', () => {
    expect(getPaperFormat('\\documentclass{article}')).toBe('letterpaper');
  });
});

describe('findBalanced', () => {
  it('matches across nesting', () => {
    const s = '\\author{Foo {Bar} Baz}';
    const open = s.indexOf('{');
    expect(s.slice(open + 1, findBalanced(s, open) - 1)).toBe('Foo {Bar} Baz');
  });

  it('ignores escaped braces', () => {
    const s = '\\title{a \\{ b}';
    const open = s.indexOf('{');
    expect(s.slice(open + 1, findBalanced(s, open) - 1)).toBe('a \\{ b');
  });

  it('reports unbalanced input rather than guessing', () => {
    expect(findBalanced('\\title{oops', 6)).toBe(-1);
  });
});

describe('documentclass', () => {
  it('parses name and options', () => {
    const cls = parseDocumentClass(DOC);
    expect(cls?.name).toBe('article');
    expect(cls?.options).toEqual(['11pt', 'a4paper']);
  });

  it('changes the class without disturbing its options', () => {
    expect(setDocumentClass(DOC, 'report')).toContain('\\documentclass[11pt,a4paper]{report}');
  });

  it('replaces the paper size rather than accumulating sizes', () => {
    const out = setDocumentClassOption(DOC, 'letterpaper', PAPER_OPTIONS);
    expect(out).toContain('\\documentclass[11pt,letterpaper]{article}');
    expect(out).not.toContain('a4paper');
  });

  it('adds an option from a group the document has not used', () => {
    const out = setDocumentClassOption(DOC, 'twocolumn', COLUMN_OPTIONS);
    expect(getDocumentClassOption(out, COLUMN_OPTIONS)).toBe('twocolumn');
    // Existing options survive.
    expect(getDocumentClassOption(out, PAPER_OPTIONS)).toBe('a4paper');
    expect(getDocumentClassOption(out, FONT_SIZE_OPTIONS)).toBe('11pt');
  });

  it('clears a group when passed null', () => {
    const out = setDocumentClassOption(DOC, null, FONT_SIZE_OPTIONS);
    expect(out).toContain('\\documentclass[a4paper]{article}');
  });

  it('drops the bracket group entirely when the last option goes', () => {
    const one = '\\documentclass[a4paper]{article}';
    expect(setDocumentClassOption(one, null, PAPER_OPTIONS)).toBe('\\documentclass{article}');
  });

  it('leaves a document with no class alone', () => {
    expect(setDocumentClassOption('hello', 'a4paper', PAPER_OPTIONS)).toBe('hello');
  });
});

describe('usepackage', () => {
  it('is idempotent — setting the same thing twice adds one line', () => {
    const once = ensurePackage(DOC, 'geometry', 'margin=1in');
    const twice = ensurePackage(once, 'geometry', 'margin=1in');
    expect(twice).toBe(once);
    expect(twice.match(/\\usepackage\[[^\]]*\]\{geometry\}/g)).toHaveLength(1);
  });

  it('rewrites options in place instead of adding a second load', () => {
    const once = ensurePackage(DOC, 'geometry', 'margin=1in');
    const changed = ensurePackage(once, 'geometry', 'margin=2cm');
    expect(changed.match(/\{geometry\}/g)).toHaveLength(1);
    expect(getPackageOptions(changed, 'geometry')).toBe('margin=2cm');
  });

  it('recognises a package loaded on a shared line', () => {
    const shared = '\\documentclass{article}\n\\usepackage{amsmath,amssymb}\n\\begin{document}\n\\end{document}';
    expect(hasPackage(shared, 'amssymb')).toBe(true);
    // ...and refuses to rewrite it, since re-splitting could reorder loads.
    expect(ensurePackage(shared, 'amssymb', 'foo')).toBe(shared);
    expect(removePackage(shared, 'amssymb')).toBe(shared);
  });

  it('inserts after the last existing package, above \\begin{document}', () => {
    const out = ensurePackage(DOC, 'graphicx');
    expect(out.indexOf('\\usepackage{graphicx}')).toBeGreaterThan(out.indexOf('\\usepackage{amsmath}'));
    expect(out.indexOf('\\usepackage{graphicx}')).toBeLessThan(preambleEnd(out));
  });

  it('inserts after the class when there are no packages yet', () => {
    const bare = '\\documentclass{article}\n\\begin{document}\n\\end{document}';
    const out = ensurePackage(bare, 'geometry', 'margin=1in');
    expect(out).toBe('\\documentclass{article}\n\\usepackage[margin=1in]{geometry}\n\\begin{document}\n\\end{document}');
  });

  it('removes a package it owns, and its line', () => {
    const out = removePackage(DOC, 'amsmath');
    expect(hasPackage(out, 'amsmath')).toBe(false);
    expect(out).not.toContain('\n\n\n');
  });

  it('ignores a package loaded after \\begin{document}', () => {
    const late = '\\documentclass{article}\n\\begin{document}\n\\usepackage{tikz}\n\\end{document}';
    expect(hasPackage(late, 'tikz')).toBe(false);
  });
});

describe('title fields', () => {
  it('round-trips a value', () => {
    const out = setField(DOC, 'title', 'A New Title');
    expect(getField(out, 'title')).toBe('A New Title');
  });

  it('preserves nested markup in a neighbouring field', () => {
    const src = '\\documentclass{article}\n\\author{A \\textbf{B}}\n\\begin{document}\n\\end{document}';
    expect(getField(src, 'author')).toBe('A \\textbf{B}');
    const out = setField(src, 'author', 'C');
    expect(out).toContain('\\author{C}');
    expect(out).not.toContain('textbf');
  });

  it('adds the command when the document lacks it', () => {
    const bare = '\\documentclass{article}\n\\begin{document}\n\\end{document}';
    const out = setField(bare, 'title', 'Hello');
    expect(getField(out, 'title')).toBe('Hello');
    expect(out.indexOf('\\title')).toBeLessThan(preambleEnd(out));
  });

  it('handles an empty value', () => {
    expect(getField(setField(DOC, 'date', ''), 'date')).toBe('');
  });
});

describe('line spacing', () => {
  it('defaults to single', () => {
    expect(getLineSpacing(DOC)).toBe('single');
  });

  it('sets spacing and loads setspace', () => {
    const out = setLineSpacing(DOC, 'double');
    expect(getLineSpacing(out)).toBe('double');
    expect(hasPackage(out, 'setspace')).toBe(true);
  });

  it('swaps rather than stacks when changed again', () => {
    const out = setLineSpacing(setLineSpacing(DOC, 'double'), 'onehalf');
    expect(getLineSpacing(out)).toBe('onehalf');
    expect(out).not.toContain('\\doublespacing');
    expect(out.match(/\{setspace\}/g)).toHaveLength(1);
  });
});

describe('margins', () => {
  it('reports no margin when geometry is absent', () => {
    expect(getMargin(DOC)).toBeNull();
  });

  it('round-trips, and updating twice keeps one geometry load', () => {
    const once = setMargin(DOC, '1in');
    expect(getMargin(once)).toBe('1in');
    const twice = setMargin(once, '2.5cm');
    expect(getMargin(twice)).toBe('2.5cm');
    expect(twice.match(/\{geometry\}/g)).toHaveLength(1);
  });

  it('preserves other geometry options', () => {
    const withOpts = ensurePackage(DOC, 'geometry', 'a4paper,landscape');
    const out = setMargin(withOpts, '1in');
    expect(getPackageOptions(out, 'geometry')).toBe('a4paper,landscape,margin=1in');
    expect(getMargin(out)).toBe('1in');
  });
});
