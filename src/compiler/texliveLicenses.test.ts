// @vitest-environment node
/**
 * Licence compliance for what the image serves from /texlive/ (#35): the
 * engine is object code built from SwiftLaTeX (AGPL-3.0) and pdfTeX (GPL),
 * and the TeX tree is TeX Live packages under LPPL, GPL, OFL and others.
 * THIRD_PARTY_LICENSES.txt must name each package's licence and carry the
 * text of each distinct licence, and the source offer must be pinned.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { texliveSection, LICENSE_TEXTS } from '../../scripts/texlive/licenses-section.mjs';

const root = path.resolve(__dirname, '..', '..');
const licDir = path.join(root, 'scripts', 'texlive', 'licenses');
const lock = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'texlive', 'texlive-lock.json'), 'utf8'));

const info = {
  engine: {
    name: 'SwiftLaTeX pdfTeX (pdfTeX 1.40.21 with BibTeX, built with Emscripten)',
    release: 'v20022022',
    license: 'AGPL-3.0',
    url: lock.engine.url,
    sha256: lock.engine.sha256,
    source: lock.engine.source,
  },
  texlive: lock.texlive,
  packages: Object.fromEntries(Object.entries(lock.packages).map(([n, p]) => [n, (p as { license: string }).license])),
  generated: ['pdftex/pdftex.map', 'pdftex/language.dat', 'pdftex/swiftlatexpdftex.fmt'],
};

describe('engine source offer', () => {
  it('pins the tagged SwiftLaTeX source archive by SHA-256, from the official repository', () => {
    expect(lock.engine.source.url).toBe('https://github.com/SwiftLaTeX/SwiftLaTeX/archive/refs/tags/v20022022.tar.gz');
    expect(lock.engine.source.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the same release as the binary it is the source of', () => {
    expect(lock.engine.url).toContain('/v20022022/');
    expect(lock.engine.source.url).toContain('v20022022');
  });
});

describe('the licence texts shipped with the image', () => {
  it('every text a licence identifier maps to exists and is not empty', () => {
    for (const files of Object.values(LICENSE_TEXTS) as string[][]) {
      for (const f of files) expect(fs.statSync(path.join(licDir, f)).size, f).toBeGreaterThan(500);
    }
  });

  it('match the SHA-256 recorded next to their origin in SOURCES.txt', () => {
    const sources = fs.readFileSync(path.join(licDir, 'SOURCES.txt'), 'utf8');
    for (const f of fs.readdirSync(licDir).filter((n) => n.endsWith('.txt') && n !== 'SOURCES.txt' && n !== 'MIT.txt')) {
      const sum = createHash('sha256').update(fs.readFileSync(path.join(licDir, f))).digest('hex');
      expect(sources, `${f} hash`).toContain(sum);
    }
  });

  it('are the real licences, not a stub', () => {
    const read = (f: string) => fs.readFileSync(path.join(licDir, f), 'utf8');
    expect(read('LPPL-1.3c.txt')).toContain('LPPL Version 1.3c');
    expect(read('GPL-2.0.txt')).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(read('GPL-3.0.txt')).toContain('Version 3, 29 June 2007');
    expect(read('OFL-1.1.txt')).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });
});

describe('the TeX section of THIRD_PARTY_LICENSES.txt', () => {
  const { text, unknown } = texliveSection(info, licDir);

  it('knows a licence text or an explicit note for every package in the lock', () => {
    // A newly added package with a licence this does not know must fail the
    // build rather than ship without its text.
    expect(unknown).toEqual([]);
  });

  it('names the engine, its licence, its release and where its source is', () => {
    expect(text).toContain('SwiftLaTeX');
    expect(text).toContain('AGPL-3.0');
    expect(text).toContain('v20022022');
    expect(text).toContain('/source/swiftlatex-v20022022-source.tar.gz');
    expect(text).toContain('/source/papyr-engine-patch.tar.gz');
    expect(text).toContain('/source/README.txt');
    expect(text).toContain(lock.engine.source.sha256);
  });

  it('lists every package with its licence identifier', () => {
    for (const [name, license] of Object.entries(info.packages)) {
      expect(text).toContain(`  ${name}: ${license}\n`);
    }
  });

  it('carries the full LPPL, GPL and OFL texts', () => {
    expect(text).toContain('LPPL Version 1.3c');
    expect(text).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(text).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });

  it('gives each distinct licence text once', () => {
    expect(text.split('LPPL Version 1.3c  2008-05-04').length - 1).toBe(1);
    expect(text.split('Version 3, 29 June 2007').length - 1).toBe(1);
  });

  it('says every TeX Live file is unmodified and lists the files Papyr generated', () => {
    expect(text).toMatch(/copied unmodified/);
    expect(text).toContain('NOT TeX\nLive files');
    for (const f of info.generated) expect(text).toContain(`  ${f}\n`);
  });

  it('reports a licence identifier it has no text for', () => {
    const odd = texliveSection({ ...info, packages: { weird: 'brand-new-licence' } }, licDir);
    expect(odd.unknown).toEqual(['brand-new-licence']);
  });

  it('treats a multi-licence package as each of its licences', () => {
    const multi = texliveSection({ ...info, packages: { pgf: 'lppl1.3c gpl2 fdl' } }, licDir);
    expect(multi.unknown).toEqual([]);
    expect(multi.text).toContain('GNU GENERAL PUBLIC LICENSE');
  });
});
