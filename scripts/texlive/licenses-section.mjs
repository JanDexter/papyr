// The part of THIRD_PARTY_LICENSES.txt that covers the TeX engine and the
// TeX Live files the image serves from /texlive/ (#35).
//
// Input is dist/texlive/licenses.json, written by scripts/fetch-texlive.mjs
// from the TeX Live database's licence identifier for each package. Output
// is the engine's notice, the licence of every package, the full text of
// each distinct licence once, and what is and is not a TeX Live file.

import fs from 'node:fs';
import path from 'node:path';

/**
 * TeX Live (CTAN catalogue) licence identifier -> the licence text files in
 * scripts/texlive/licenses/ that apply. An identifier with no text file is
 * one with no single canonical text (public domain, Knuth's licence, "other
 * free"): its terms are in the notices at the top of each package's files,
 * which are served unmodified.
 */
export const LICENSE_TEXTS = {
  'lppl1.3c': ['LPPL-1.3c.txt'],
  'lppl1.3': ['LPPL-1.3c.txt', 'LPPL-1.3.txt'],
  'lppl1.2': ['LPPL-1.2.txt'],
  'lppl1': ['LPPL-1.0.txt'],
  // "lppl" without a version: the package names no version, so every text
  // that could apply is given.
  'lppl': ['LPPL-1.3c.txt', 'LPPL-1.3.txt', 'LPPL-1.2.txt', 'LPPL-1.0.txt'],
  'gpl': ['GPL-2.0.txt', 'GPL-3.0.txt'],
  'gpl2': ['GPL-2.0.txt'],
  'gpl2+': ['GPL-2.0.txt'],
  'gpl3+': ['GPL-3.0.txt'],
  'lgpl2.1': ['LGPL-2.1.txt'],
  'ofl': ['OFL-1.1.txt'],
  'gfl': ['GUST-FONT-LICENSE.txt'],
  'mit': ['MIT.txt'],
};

/** Identifiers whose terms are not a standard text. */
const NO_TEXT_NOTE = {
  'pd': 'public domain: no licence text',
  'knuth': 'Knuth\'s licence for TeX and its fonts (files may be changed only under another name); stated in each file\'s header',
  'other-free': 'a free licence particular to the package; stated in its files',
  'collection': 'a collection: each file carries its own notice',
  'see TeX Live': 'not recorded in the TeX Live database; each file carries its own notice',
  'fdl': 'GNU Free Documentation Licence, which covers the package\'s documentation; documentation is not served',
};

const bar = '#'.repeat(78);
const rule = '-'.repeat(78);

/**
 * @param {object} info   parsed licenses.json
 * @param {string} licenseDir  scripts/texlive/licenses
 * @returns {{ text: string, unknown: string[] }}
 */
export function texliveSection(info, licenseDir) {
  const names = Object.keys(info.packages).sort();
  const ids = new Set();
  for (const n of names) for (const id of splitIds(info.packages[n])) ids.add(id);

  const files = new Set();
  const unknown = [];
  for (const id of ids) {
    if (LICENSE_TEXTS[id]) LICENSE_TEXTS[id].forEach((f) => files.add(f));
    else if (!NO_TEXT_NOTE[id]) unknown.push(id);
  }

  let out = `\n\n${bar}\n# TeX engine and TeX files served from /texlive/ (#35): the engine and ${names.length} TeX Live ${info.texlive} packages\n${bar}\n`;

  out += `\n${rule}\n${info.engine.name}\nLicense: ${info.engine.license}\n\n`
    + 'The TeX engine in /texlive/engine/ is SwiftLaTeX\'s build of pdfTeX 1.40.21\n'
    + 'with BibTeX, compiled to WebAssembly with Emscripten. SwiftLaTeX is\n'
    + 'licensed under the GNU Affero General Public License, version 3 (the same\n'
    + 'licence as Papyr; the text is in LICENSE.txt). It contains pdfTeX and web2c\n'
    + '(GNU General Public License, version 2 or later), xpdf (GPL), and other\n'
    + 'components that keep their own notices in the source, plus the Emscripten\n'
    + 'runtime (MIT), zlib and libpng. The GPL texts are reproduced below.\n\n'
    + `Release: ${info.engine.release}\n`
    + `Binary:  ${info.engine.url}\n         SHA-256 ${info.engine.sha256}\n\n`
    + 'Corresponding Source, offered from this server:\n'
    + '  /source/swiftlatex-v20022022-source.tar.gz   SwiftLaTeX at tag v20022022\n'
    + `    (${info.engine.source.url}\n     SHA-256 ${info.engine.source.sha256})\n`
    + '  /source/papyr-engine-patch.tar.gz            Papyr\'s change to the engine script\n'
    + '  /source/README.txt                           what each archive is\n\n'
    + 'Papyr changes only the engine\'s JavaScript file (engine/swiftlatexpdftex.js):\n'
    + 'its lookup of TeX files on a third-party web service is replaced by lookups on\n'
    + 'this server, and commands for the compile worker are added. The upstream file,\n'
    + 'the file as served, and the patch script are in papyr-engine-patch.tar.gz. The\n'
    + 'WebAssembly file is unchanged.\n';

  out += `\n${rule}\nTeX Live ${info.texlive} files in /texlive/pdftex/\n\n`
    + 'These are TeX Live files, each under its own free licence, listed below.\n'
    + 'Every one is copied unmodified from its package archive, byte for byte, which\n'
    + 'is what the LaTeX Project Public License asks of a distributed file (a changed\n'
    + 'file must be given another name). The archives are named and SHA-256-pinned in\n'
    + 'scripts/texlive/texlive-lock.json in the Papyr source. Each file keeps the\n'
    + 'copyright and licence notice in its own header.\n\n'
    + 'These files are generated by Papyr when the server is built. They are NOT TeX\n'
    + 'Live files and are not covered by the licences below. A TeX Live installation\n'
    + 'writes its own copy of each at install time:\n'
    + (info.generated || []).map((f) => `  ${f}`).join('\n')
    + '\n(pdftex.map and language.dat are assembled from TeX Live files and say so in\n'
    + 'their first lines; the entries for the Base 35 PostScript fonts are derived\n'
    + 'from TeX Live\'s dvips35.map. swiftlatexpdftex.fmt is the LaTeX format built by\n'
    + 'the engine from the unmodified TeX Live files.)\n';

  out += `\n${rule}\nLicence of each package (TeX Live / CTAN catalogue identifier)\n\n`;
  for (const n of names) out += `  ${n}: ${info.packages[n]}\n`;

  out += '\nIdentifiers without a licence text of their own:\n';
  for (const id of [...ids].filter((i) => NO_TEXT_NOTE[i]).sort()) out += `  ${id}: ${NO_TEXT_NOTE[id]}\n`;

  out += '\nLicence texts, each once. "lppl1.3" is given as 1.3c and 1.3; a package that\n'
    + 'names no version ("lppl", "gpl") is given every version that could apply.\n';
  for (const f of [...files].sort()) {
    const text = fs.readFileSync(path.join(licenseDir, f), 'utf8').replace(/\r\n/g, '\n').trim();
    out += `\n${rule}\n${f.replace(/\.txt$/, '')}\n${rule}\n\n${text}\n`;
  }
  return { text: out, unknown };
}

function splitIds(value) {
  // "lppl1.3c gpl2 fdl" is three licences; "see TeX Live" is one identifier.
  if (value === 'see TeX Live') return [value];
  return String(value).split(/\s+/).filter(Boolean);
}
