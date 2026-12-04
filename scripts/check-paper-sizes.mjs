// Sanity check for the preview's page-size arithmetic.
// Run: node scripts/check-paper-sizes.mjs   (CI runs it)
//
// This script used to hold its own copy of a documentclass-option -> inches
// table and a `paperPixelSize` that guessed the page from LaTeX source at
// 72 px per inch. It passed while the preview was 1.5x too wide, because it
// checked the table against itself and never the size on screen (#84).
//
// The preview no longer guesses: it reads each page's size from the compiled
// PDF, in points, and src/components/latex/previewGeometry.ts turns points
// into CSS pixels. So this now checks that module, and it checks the real
// one: the TypeScript is transpiled and imported, not mirrored here.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = join(root, 'src/components/latex/previewGeometry.ts');
const { outputText } = ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const work = mkdtempSync(join(tmpdir(), 'papyr-paper-sizes-'));
const compiled = join(work, 'previewGeometry.mjs');
writeFileSync(compiled, outputText);
const g = await import(pathToFileURL(compiled).href);
rmSync(work, { recursive: true, force: true });

// PDF page sizes in points (1/72 in), as pdflatex writes them.
const PT = {
  letter:      { width: 612,     height: 792 },
  legal:       { width: 612,     height: 1008 },
  executive:   { width: 522,     height: 756 },
  a4:          { width: 595.276, height: 841.89 },
  a5:          { width: 419.528, height: 595.276 },
  b5:          { width: 498.898, height: 708.661 },
  a4Landscape: { width: 841.89,  height: 595.276 },
  beamer:      { width: 362.835, height: 272.126 },  // 128 x 96 mm
};
const ZOOM_RANGE = { min: 50, max: 300 };

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `   (${detail})`}`);
}

// 100% is physical size: 96 CSS px per inch, 4/3 px per point.
check('100% is 4/3 CSS px per point', Math.abs(g.CSS_PX_PER_PT - 4 / 3) < 1e-12, `got ${g.CSS_PX_PER_PT}`);

function expectSize(name, size, width, height) {
  const r = g.pageCssSize(size, 100);
  check(
    `${name.padEnd(13)} at 100% -> ${String(r.width).padStart(4)} x ${String(r.height).padStart(4)} px`,
    r.width === width && r.height === height,
    `expected ${width} x ${height}`,
  );
}
expectSize('letter', PT.letter, 816, 1056);
expectSize('legal', PT.legal, 816, 1344);
expectSize('executive', PT.executive, 696, 1008);
expectSize('a4', PT.a4, 794, 1123);
expectSize('a5', PT.a5, 559, 794);
expectSize('b5', PT.b5, 665, 945);
expectSize('a4 landscape', PT.a4Landscape, 1123, 794);
expectSize('beamer 4:3', PT.beamer, 484, 363);

// Fit-to-width: the widest page spans the pane minus its padding, to the
// pixel, and is never wider. The old code was 150% of the pane here.
for (const [name, size] of Object.entries(PT)) {
  for (const pane of [700, 911, 1280]) {
    const zoom = g.fitWidthZoom([size], pane, { min: 1, max: 100000 });
    const width = g.pageCssSize(size, zoom).width;
    const available = pane - 2 * g.PREVIEW_PADDING;
    check(
      `fit ${name.padEnd(13)} in a ${String(pane).padStart(4)} px pane -> ${width} px of ${available}`,
      width <= available && available - width <= 1,
      `zoom ${zoom}`,
    );
  }
}

// The bug, stated directly: a pane with exactly 816 px of room fits a
// letter page at 100%, not at 150% (or 66%).
{
  const zoom = g.fitWidthZoom([PT.letter], 816 + 2 * g.PREVIEW_PADDING, ZOOM_RANGE);
  check('816 px of room fits a letter page at 100%', Math.abs(zoom - 100) < 0.05, `got ${zoom}%`);
}

// Mixed page sizes fit by the widest page.
{
  const pages = [PT.letter, { width: 792, height: 612 }];
  const zoom = g.fitWidthZoom(pages, 900, ZOOM_RANGE);
  const widest = g.pageCssSize(pages[1], zoom).width;
  check('mixed sizes fit by the widest page', widest <= 900 - 2 * g.PREVIEW_PADDING && g.pageCssSize(pages[0], zoom).width < widest);
}

// The zoom range is respected, and a hidden pane is not fitted.
check('fit never exceeds the zoom range', g.fitWidthZoom([PT.a5], 5000, ZOOM_RANGE) === 300 && g.fitWidthZoom([PT.a4Landscape], 300, ZOOM_RANGE) === 50);
check('a hidden pane (width 0) is not fitted', g.fitWidthZoom([PT.letter], 0, ZOOM_RANGE) === null);

// Zoom is a real size change: the scroll height follows it, so there is no
// blank tail under the last page at 50% and nothing cut off at 300%.
{
  const pages = [PT.letter, PT.letter, PT.letter];
  const expected = z => 2 * g.PREVIEW_PADDING + 3 * g.pageCssSize(PT.letter, z).height + 2 * g.PAGE_GAP;
  check('scroll height follows the zoom (50%, 100%, 300%)', [50, 100, 300].every(z => g.contentHeight(pages, z) === expected(z)));
}

// Distinct paper sizes still come out distinct (the bug before this one:
// every format rendered at the same 600 px width).
{
  const widths = new Set(Object.values(PT).map(size => g.pageCssSize(size, 100).width));
  check('distinct widths across paper sizes', widths.size >= 6, `${widths.size} distinct`);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
