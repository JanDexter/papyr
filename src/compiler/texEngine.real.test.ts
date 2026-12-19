// @vitest-environment node
/**
 * The real engine, not a fake (#35): SwiftLaTeX's pdfTeX running over the
 * TeX tree that scripts/fetch-texlive.mjs builds, compiling documents with
 * the same compile sequence the browser worker uses.
 *
 * It needs the built tree, which is hundreds of megabytes and not in the
 * repository, so the suite is skipped unless one is found: PAPYR_TEXLIVE_DIR,
 * or public/texlive or dist/texlive. A skip is printed with the reason
 * when the tree is unavailable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startNodeEngine, type NodeEngine } from '../../scripts/texlive/node-engine.mjs';
import { compileWithEngine, type EngineChannel } from './texEngine';
import { parseLog } from '../core';
import { enableCitationLinks } from '../editor/citationLinks';
import type { CompileRequest } from './types';

const root = path.resolve(__dirname, '..', '..');
const treeDir = [process.env.PAPYR_TEXLIVE_DIR, path.join(root, 'public', 'texlive'), path.join(root, 'dist', 'texlive')]
  .find((d): d is string => !!d && fs.existsSync(path.join(d, 'manifest.json')));

if (!treeDir) {
  console.warn('texEngine.real.test: SKIPPED, no built TeX tree (run node scripts/fetch-texlive.mjs or set PAPYR_TEXLIVE_DIR)');
}

const ARTICLE = String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage[colorlinks]{hyperref}
\title{Browser compile}
\author{Papyr}
\begin{document}
\maketitle
\section{Introduction}\label{sec:intro}
The Basel problem: \begin{equation}\sum_{n=1}^{\infty}\frac{1}{n^2}=\frac{\pi^2}{6}\end{equation}
See Section~\ref{sec:intro} and \cite{knuth84}.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
`;
const BIB = `@book{knuth84,
  author = {Donald E. Knuth},
  title = {The TeXbook},
  publisher = {Addison-Wesley},
  year = {1984}
}
`;

const tex = (...lines: string[]) => lines.join('\n') + '\n';

function request(files: Record<string, string>, rootFile = 'main.tex'): CompileRequest {
  return { projectId: 'p', rootFile, files: new Map(Object.entries(files)), dirtyBuffers: new Map(), cleanBuild: false };
}

async function pdfText(pdf: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: pdf.slice() }).promise;
  let out = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    out += (await page.getTextContent()).items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
  }
  return out;
}

describe.skipIf(!treeDir)('real pdfTeX engine', () => {
  let engine: NodeEngine;
  let channel: EngineChannel;
  const opts = { clean: true, parseLog };

  beforeAll(async () => {
    engine = await startNodeEngine({ treeDir: treeDir! });
    const manifest = JSON.parse(fs.readFileSync(path.join(treeDir!, 'manifest.json'), 'utf8'));
    const fmt = fs.readFileSync(path.join(treeDir!, 'pdftex', manifest.format));
    const r = await engine.call({ cmd: 'papyr:preload', files: [{ name: manifest.format, data: new Uint8Array(fmt) }] });
    expect(r.result).toBe('ok');
    channel = { call: (msg) => engine.call(msg) };
  }, 120_000);
  afterAll(() => engine?.close());

  it('compiles an article with amsmath, graphicx and hyperref, and BibTeX citations', async () => {
    const result = await compileWithEngine(channel, request({ 'main.tex': ARTICLE, 'refs.bib': BIB }), opts);
    expect(result.errors.filter((e) => e.type === 'error')).toEqual([]);
    expect(result.pdf).not.toBeNull();
    expect(Buffer.from(result.pdf!.subarray(0, 5)).toString()).toBe('%PDF-');
    // Title, a typeset equation's operand, the resolved \ref and the
    // BibTeX-produced reference all have to be in the PDF's own text.
    const text = await pdfText(result.pdf!);
    expect(text).toContain('Browser compile');
    expect(text).toContain('Introduction');
    expect(text).toMatch(/Section\s+1/);
    expect(text).toContain('Knuth');
    expect(text).toContain('Addison-Wesley');
    expect(text).not.toContain('[?]');
    expect(result.passes).toBeGreaterThanOrEqual(3);
  }, 180_000);

  it('reports a LaTeX error with its line and no PDF', async () => {
    const result = await compileWithEngine(
      channel,
      request({ 'main.tex': tex(String.raw`\documentclass{article}`, String.raw`\begin{document}`, String.raw`\undefinedmacro`, String.raw`\end{document}`) }),
      opts,
    );
    expect(result.pdf).toBeNull();
    const err = result.errors.find((e) => e.type === 'error');
    expect(err?.message).toMatch(/Undefined control sequence/);
    expect(err?.line).toBe(3);
  }, 120_000);

  it.each([
    {
      description: 'a legacy article',
      preamble: '',
      bibliographyStyle: 'plain',
    },
    {
      description: 'a natbib article',
      preamble: String.raw`\usepackage[numbers]{natbib}`,
      bibliographyStyle: 'plainnat',
    },
    {
      description: 'an article loading hyperref in a separate preamble',
      preamble: String.raw`\input{preamble}`,
      bibliographyStyle: 'plain',
    },
  ])('enables a BibTeX citation and its destination in $description', async ({ preamble, bibliographyStyle }) => {
    const source = ARTICLE.replace(String.raw`\usepackage[colorlinks]{hyperref}`, preamble)
      .replace(String.raw`\bibliographystyle{plain}`, `\\bibliographystyle{${bibliographyStyle}}`);
    const linked = enableCitationLinks(source)!;
    const result = await compileWithEngine(channel, request({
      'main.tex': linked,
      'refs.bib': BIB,
      'preamble.tex': String.raw`\usepackage[colorlinks]{hyperref}`,
    }), opts);
    expect(result.errors.filter((error) => error.type === 'error')).toEqual([]);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: result.pdf!.slice() });
    try {
      const doc = await task.promise;
      const page = await doc.getPage(1);
      expect(await page.getAnnotations()).toEqual(expect.arrayContaining([
        expect.objectContaining({ subtype: 'Link', dest: 'cite.knuth84' }),
      ]));
      expect(await doc.getDestination('cite.knuth84')).toBeTruthy();
    } finally {
      await task.destroy();
    }
  }, 120_000);

  it('says so when a package is not in the tree', async () => {
    const result = await compileWithEngine(
      channel,
      request({ 'main.tex': tex(String.raw`\documentclass{article}`, String.raw`\usepackage{nosuchpackagexyz}`, String.raw`\begin{document}x\end{document}`) }),
      opts,
    );
    expect(result.pdf).toBeNull();
    expect(result.errors.some((e) => /nosuchpackagexyz\.sty.*not among them/.test(e.message))).toBe(true);
  }, 120_000);

  it('compiles a multi-file project with a subdirectory', async () => {
    const result = await compileWithEngine(
      channel,
      request({
        'main.tex': tex(String.raw`\documentclass{article}`, String.raw`\begin{document}`, String.raw`\input{chapters/one}`, String.raw`\end{document}`),
        'chapters/one.tex': 'Chapter one says hello-from-subdir.\n',
      }),
      opts,
    );
    expect(result.errors.filter((e) => e.type === 'error')).toEqual([]);
    expect(await pdfText(result.pdf!)).toContain('hello-from-subdir');
  }, 120_000);

  it('compiles an imported project with a nested root and a top-level bibliography', async () => {
    const result = await compileWithEngine(channel, request({
      'source/paper.tex': ARTICLE,
      'refs.bib': BIB,
    }, 'source/paper.tex'), opts);
    expect(result.errors.filter(e => e.type === 'error')).toEqual([]);
    expect(await pdfText(result.pdf!)).toContain('Addison-Wesley');
  }, 120_000);

  it('sets Times, the Base 35 fonts publisher classes use, from the tree', async () => {
    // Without the generated map entries pdfTeX stops at the end of the run
    // with "Font ptmr8r not found", after a clean log, and crashes.
    const result = await compileWithEngine(
      channel,
      request({
        'main.tex': tex(
          String.raw`\documentclass[conference]{IEEEtran}`,
          String.raw`\usepackage{mathptmx}`,
          String.raw`\usepackage[T1]{fontenc}`,
          String.raw`\begin{document}`,
          String.raw`\title{Times set in the browser}\author{\IEEEauthorblockN{A. Author}}\maketitle`,
          String.raw`Body text in Times-Roman.`,
          String.raw`\end{document}`,
        ),
      }),
      opts,
    );
    expect(result.errors.filter((e) => e.type === 'error')).toEqual([]);
    expect(result.crashed).toBe(false);
    expect(await pdfText(result.pdf!)).toContain('Times set in the browser');
  }, 120_000);

  it('compiles with tikz and pgfplots', async () => {
    const result = await compileWithEngine(
      channel,
      request({
        'main.tex': tex(
          String.raw`\documentclass{article}`,
          String.raw`\usepackage{pgfplots}\pgfplotsset{compat=1.18}`,
          String.raw`\begin{document}Plot below.`,
          String.raw`\begin{tikzpicture}\begin{axis}\addplot{x^2};\end{axis}\end{tikzpicture}`,
          String.raw`\end{document}`,
        ),
      }),
      opts,
    );
    expect(result.errors.filter((e) => e.type === 'error')).toEqual([]);
    expect(await pdfText(result.pdf!)).toContain('Plot below.');
  }, 120_000);

  it('never asks anyone but the tree for a file', () => {
    for (const url of engine.requests) expect(new URL(url, 'http://papyr.invalid').origin).toBe('http://papyr.invalid');
  });
});
