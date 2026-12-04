// Regenerates the PDF fixtures in this directory from the sources below.
//
//   node test-fixtures/latex-preview/build.mjs      (needs pdflatex on PATH)
//
// The PDFs are committed so the tests that read their page sizes do not
// need a TeX installation. They exist for #84: the preview used to guess
// the page size from the LaTeX source, so what matters about each fixture
// is where its page size comes from.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const body = (pages) => Array.from({ length: pages }, (_, i) => `Page ${i + 1}.`).join('\n\\newpage\n');

export const SOURCES = {
  // Letter, two pages. geometry is loaded so the class option actually
  // reaches the PDF (see the next fixture for what happens without it).
  'letter-two-pages': `\\documentclass[letterpaper]{article}
\\usepackage{geometry}
\\begin{document}
${body(2)}
\\end{document}
`,
  // The class says letterpaper and nothing else sets the PDF page size, so
  // pdflatex used the TeX installation's default paper. On the machine
  // that built the committed PDF that is A4: the source says letter and
  // the PDF is 595 x 842 pt. Rebuilding elsewhere may give a different
  // size, which is the point; the test reads the committed file.
  'letterpaper-option-only': `\\documentclass[letterpaper]{article}
\\begin{document}
${body(1)}
\\end{document}
`,
  'a4': `\\documentclass[a4paper]{article}
\\usepackage{geometry}
\\begin{document}
${body(1)}
\\end{document}
`,
  // Size and orientation set by geometry, with no paper option on the
  // class. The old guess read this as portrait letter.
  'geometry-a4-landscape': `\\documentclass{article}
\\usepackage[a4paper,landscape]{geometry}
\\begin{document}
${body(1)}
\\end{document}
`,
  // A custom size no paper-option table contains.
  'geometry-custom': `\\documentclass{article}
\\usepackage[paperwidth=5in,paperheight=7in,margin=0.5in]{geometry}
\\begin{document}
${body(1)}
\\end{document}
`,
  // Long enough that most pages are far from the viewport: lazy rendering
  // has something to skip. Used by e2e/latex-preview.spec.ts.
  'sixty-pages': `\\documentclass[letterpaper]{article}
\\usepackage{geometry}
\\begin{document}
${body(60)}
\\end{document}
`,
  // Portrait letter followed by a wider landscape page: fit-to-width has to
  // go by the widest page, and each page keeps its own size.
  'mixed-sizes': `\\documentclass[letterpaper]{article}
\\usepackage{geometry}
\\begin{document}
Page 1, portrait letter.
\\newpage
\\pdfpagewidth=11in \\pdfpageheight=8.5in
Page 2, landscape letter.
\\end{document}
`,
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const work = mkdtempSync(join(tmpdir(), 'papyr-fixtures-'));
  try {
    for (const [name, source] of Object.entries(SOURCES)) {
      writeFileSync(join(work, `${name}.tex`), source);
      const run = spawnSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', `${name}.tex`], {
        cwd: work,
        encoding: 'utf8',
        // A fixed timestamp keeps rebuilt fixtures from differing only by date.
        env: { ...process.env, SOURCE_DATE_EPOCH: '1704067200', FORCE_SOURCE_DATE: '1' },
      });
      if (run.status !== 0) {
        console.error(run.stdout);
        throw new Error(`pdflatex failed for ${name}`);
      }
      copyFileSync(join(work, `${name}.pdf`), join(here, `${name}.pdf`));
      console.log(`built ${name}.pdf`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
