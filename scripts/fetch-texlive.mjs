#!/usr/bin/env node
// Fetches and builds the TeX engine and TeX tree for bundled compilation.
// Everything it downloads is pinned and checked against SHA-256
// sums in scripts/texlive/texlive-lock.json; the running app then serves
// the result itself, from /texlive/, and contacts nobody else.
//
//   node scripts/fetch-texlive.mjs                 build into public/texlive/
//   node scripts/fetch-texlive.mjs --out dist/texlive
//   node scripts/fetch-texlive.mjs --update-lock   re-resolve packages from the
//                                                  pinned TeX Live database and
//                                                  rewrite the lock file
//   node scripts/fetch-texlive.mjs --source-out <dir>
//                                                  also write the engine's
//                                                  Corresponding Source (AGPL/GPL)
//                                                  and Papyr's patch to it, for
//                                                  the image to serve (#35)
//
//   TEXLIVE_CACHE=<dir>    where downloads are kept (default .texlive-cache/)
//   TEXLIVE_MIRROR=<url>   a TeX Live historic mirror, ending in tlnet-final/
//
// Needs `tar` with .tar.xz support. Only --update-lock calls `xz` directly.
//
// What it produces (see docs/browser-latex.md):
//   engine/swiftlatexpdftex.{js,wasm}  SwiftLaTeX's pdfTeX, patched by
//                                      scripts/texlive/patch-engine.mjs
//   pdftex/<name>                      the TeX tree, flat, one file per name
//   pdftex/swiftlatexpdftex.fmt        the LaTeX format, built here by that
//                                      same engine over that same tree
//   index.json                         the names in pdftex/
//   manifest.json                      version and sizes, read by the app
//   LICENSES.txt                       what is in the tree and its licenses
//   licenses.json                      the same, machine-readable, for
//                                      scripts/third-party-licenses.mjs

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { patchEngine } from './texlive/patch-engine.mjs';
import { startNodeEngine } from './texlive/node-engine.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK = path.join(root, 'scripts', 'texlive', 'texlive-lock.json');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const outDir = path.resolve(opt('--out', path.join(root, 'public', 'texlive')));
const cacheDir = path.resolve(process.env.TEXLIVE_CACHE || path.join(root, '.texlive-cache'));
// Windows' built-in tar can extract .tar.xz without a separate xz executable.
// Git Bash can otherwise select its own tar ahead of the system copy.
const systemTar = process.platform === 'win32' && process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'tar.exe')
  : 'tar';

// TeX Live 2025 as frozen at the end of its release cycle: "tlnet-final" no
// longer changes, which is what makes per-file checksums pinnable.
const MIRRORS = [
  process.env.TEXLIVE_MIRROR,
  'https://ftp.tug.org/historic/systems/texlive/2025/tlnet-final/',
  'https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final/',
].filter(Boolean).map((m) => (m.endsWith('/') ? m : m + '/'));

// The engine: SwiftLaTeX's release of 20 Feb 2022 (pdfTeX 1.40.21 built
// with BibTeX, AGPL-3.0, https://github.com/SwiftLaTeX/SwiftLaTeX).
const ENGINE = {
  url: 'https://github.com/SwiftLaTeX/SwiftLaTeX/releases/download/v20022022/20-02-2022.zip',
  sha256: 'cf5535ffe9cdf42f7c4522e96bba4d33db10c418a7ceb24e5d80504be7de7150',
  files: ['swiftlatexpdftex.js', 'swiftlatexpdftex.wasm'],
  // The tagged source archive from the official repository: the engine's
  // Corresponding Source (AGPL-3.0, with pdfTeX and web2c under the GPL),
  // which the image must offer to everyone it conveys the engine to.
  source: {
    url: 'https://github.com/SwiftLaTeX/SwiftLaTeX/archive/refs/tags/v20022022.tar.gz',
    sha256: '1ce48c972ef7c4801f6c30b039da12e8b08cef02993a40374d7f1089f6643060',
  },
};

// Only used by --update-lock.
const TLPDB = {
  path: 'tlpkg/texlive.tlpdb.xz',
  sha256: '56df038e9070a3d587eeceb5def3f154b2cacccef36d4295bb49e0618977c34a',
};

// The TeX Live packages to include, with their dependencies. Chosen for
// articles, reports and theses compiled with pdfLaTeX: the LaTeX and
// "recommended" collections, the fonts pdfTeX needs as Type 1 (amsfonts
// for Computer Modern, cm-super for T1-encoded CM, lm), BibTeX and common
// styles, and packages theses commonly load. XeTeX/LuaTeX-only packages
// are skipped: pdfTeX cannot use them.
const ROOTS = [
  'collection-latex', 'collection-latexrecommended',
  'amsfonts', 'cm', 'cm-super', 'lm', 'ec', 'mwe', 'bibtex', 'hyphen-base', 'hyphen-english',
  'tex-ini-files', 'babel-english', 'geometry', 'enumitem', 'siunitx', 'algorithms',
  'algorithmicx', 'algpseudocodex', 'multirow', 'fancyhdr', 'titlesec', 'csquotes', 'cleveref',
  'todonotes', 'wrapfig', 'placeins', 'appendix', 'tocbibind', 'xstring', 'soul', 'changepage',
  'makecell', 'threeparttable', 'lipsum', 'blindtext', 'preprint', 'amscls', 'tcolorbox',
  'environ', 'trimspaces', 'lastpage', 'nomencl', 'glossaries', 'doi', 'urlbst', 'apacite',
  'chicago', 'ieeetran', 'biblatex', 'times', 'helvetic', 'courier', 'psnfss', 'mathpazo',
  'fpl', 'palatino', 'txfonts', 'newtx', 'kastrup', 'pdflscape', 'subfiles', 'import',
  'standalone', 'csvsimple', 'pgfplots', 'adjustbox', 'collectbox', 'float',
  'xcolor', 'listings', 'tocloft', 'acronym', 'bigfoot', 'hyphenat', 'datetime2',
  'tracklang', 'chngcntr', 'footmisc', 'caption', 'units', 'physics', 'cancel', 'stmaryrd',
  'esint', 'mathtools', 'thmtools', 'framed', 'mdframed', 'zref', 'needspace', 'emptypage',
  'setspace', 'parskip', 'textpos', 'pdfpages', 'qrcode', 'upquote', 'ulem', 'comment',
  'etoolbox', 'xpatch', 'iftex', 'ifmtarg', 'xifthen', 'ifnextok', 'booktabs',
];
const SKIP = new Set([
  // Infrastructure and other engines: nothing pdfTeX reads at run time.
  // (texlive-scripts is kept: its dvips35.map is what the Base 35 PostScript
  // fonts' map entries are generated from, see base35Map below.)
  'texlive.infra', 'tlshell', 'texlive-msg-translations', 'texlive-scripts-extra',
  // (dvips is kept: it carries 8r.enc and 8a.enc, which the Times, Helvetica
  // and Courier map entries re-encode with.)
  'kpathsea', 'xdvi', 'dvipdfmx', 'luatex', 'luahbtex', 'metafont', 'mfware', 'modes',
  'luaotfload', 'lualibs', 'lua-uni-algos', 'lua-alt-getopt', 'lwarp', 'polyglossia',
  'lua-unicode-math', 'unicode-math', 'fontspec', 'xunicode', 'lm-math', 'euenc', 'mathspec',
  'xltxtra', 'ltx-talk', 'glyphlist', 'colorprofiles', 'extractbb', 'makeindex', 'tex',
  'texlive-common', 'texlive-en', 'enctex', 'knuth-local', 'mflogo', 'xetex', 'xetexconfig',
  'latex-bin', 'pdftex-quiet', 'dehyph', 'hyphenex', 'hyph-utf8-all',
  'minted', 'pygmentex', 'mptopdf', 'luacolor', 'luamplib',
]);

// Where pdfTeX looks, in kpathsea's order: the first subtree wins a
// basename clash. Everything else in a package (Lua, OpenType, sources,
// scripts) is left out.
const SUBTREES = [
  'tex/latex', 'tex/generic', 'tex/plain',
  'fonts/tfm', 'fonts/vf', 'fonts/type1', 'fonts/enc', 'fonts/map/pdftex', 'fonts/map/dvips',
  'bibtex/bst', 'bibtex/bib', 'bibtex/csf',
];

const log = (...a) => console.log('[texlive]', ...a);

// Every TeX Live file is copied byte for byte, because the LaTeX Project
// Public License lets a changed file be distributed only under another
// name. These two files are not copies: a TeX Live install writes its own
// pdftex.map (updmap) and language.dat (fmtutil) at install time, and the
// engine looks for exactly these names, so Papyr writes its own the same
// way. The header says so, and licenses.json lists them.
const GENERATED_HEADER = [
  '% Generated by Papyr (scripts/fetch-texlive.mjs) when this server was built.',
  '% This is NOT a TeX Live file: TeX Live generates its own copy of this file',
  '% when it is installed. The entries below are copied from TeX Live files',
  '% (and, for the Base 35 PostScript fonts, derived from TeX Live dvips35.map).',
  '',
  '',
].join('\n');
// Files in the output that Papyr wrote or built, not copies of TeX Live files.
const GENERATED_FILES = [
  'pdftex/pdftex.map', 'pdftex/language.dat', 'pdftex/swiftlatexpdftex.fmt',
  'index.json', 'manifest.json', 'licenses.json', 'LICENSES.txt',
];

function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

async function download(relOrUrl, expected, name) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, name);
  try {
    const buf = fs.readFileSync(file);
    if (!expected || sha256(buf) === expected) return buf;
    fs.rmSync(file, { force: true });
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  const urls = /^https:/.test(relOrUrl) ? [relOrUrl] : MIRRORS.map((m) => m + relOrUrl);
  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const got = sha256(buf);
      if (expected && got !== expected) {
        throw new Error(`checksum mismatch for ${name}: expected ${expected}, got ${got}`);
      }
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      return buf;
    } catch (e) {
      lastErr = new Error(`${url}: ${e.message}`);
    }
  }
  throw lastErr;
}

// Minimal ZIP reader: the engine release is a zip, and Node has inflate
// but no zip support. Stored and deflated entries only.
function unzip(buf, wanted) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;
    const base = name.split('/').pop();
    if (!wanted.includes(base)) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    out[base] = method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data);
  }
  for (const w of wanted) if (!out[w]) throw new Error(`${w} missing from the engine release`);
  return out;
}

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30, ...opts });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${cmdArgs.join(' ')} failed: ${r.error?.message || r.stderr?.toString()}`);
  }
  return r.stdout;
}

function parseTlpdb(text) {
  const db = new Map();
  let cur = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('name ')) {
      cur = { name: line.slice(5), depend: [], execute: [], license: '' };
      db.set(cur.name, cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith('depend ')) cur.depend.push(line.slice(7));
    else if (line.startsWith('execute ')) cur.execute.push(line.slice(8).trim());
    else if (line.startsWith('category ')) cur.category = line.slice(9);
    else if (line.startsWith('catalogue-license ')) cur.license = line.slice(18);
    else if (line.startsWith('containerchecksum ')) cur.sha512 = line.slice(18);
  }
  return db;
}

async function updateLock() {
  const xzBuf = await download(TLPDB.path, TLPDB.sha256, 'texlive.tlpdb.xz');
  const text = run('xz', ['-dc'], { input: xzBuf }).toString('utf8');
  const db = parseTlpdb(text);
  const order = [];
  const seen = new Set();
  const walk = (n) => {
    if (seen.has(n) || SKIP.has(n) || n.endsWith('.ARCH')) return;
    const p = db.get(n);
    if (!p) throw new Error(`package ${n} is not in TeX Live 2025`);
    seen.add(n);
    if (p.category !== 'Collection' && p.category !== 'Scheme') order.push(n);
    p.depend.forEach(walk);
  };
  ROOTS.forEach(walk);
  const packages = {};
  const maps = [];
  const hyphenation = [];
  for (const n of order.sort()) {
    const p = db.get(n);
    const buf = await download(`archive/${n}.tar.xz`, null, `${n}.tar.xz`);
    const got512 = createHash('sha512').update(buf).digest('hex');
    if (got512 !== p.sha512) throw new Error(`${n}: does not match the TeX Live database checksum`);
    packages[n] = { sha256: sha256(buf), license: p.license || 'see TeX Live' };
    for (const e of p.execute) {
      const m = e.match(/^add(Mixed)?Map\s+(\S+)/);
      if (m) maps.push(m[2]);
      if (e.startsWith('AddHyphen')) hyphenation.push(e);
    }
    log('locked', n);
  }
  const lock = { texlive: '2025', engine: ENGINE, packages, maps: [...new Set(maps)].sort(), hyphenation };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 1) + '\n');
  log(`wrote ${path.relative(root, LOCK)}: ${order.length} packages`);
}

// The URW Type 1 file that carries each Adobe Base 35 PostScript name.
// dvips35.map names the fonts the Adobe way and downloads nothing; updmap
// pairs them with these files to make pdftex_dl14.map.
const URW = {
  'Times-Roman': 'utmr8a', 'Times-Italic': 'utmri8a', 'Times-Bold': 'utmb8a', 'Times-BoldItalic': 'utmbi8a',
  'Helvetica': 'uhvr8a', 'Helvetica-Oblique': 'uhvro8a', 'Helvetica-Bold': 'uhvb8a', 'Helvetica-BoldOblique': 'uhvbo8a',
  'Helvetica-Narrow': 'uhvr8an', 'Helvetica-Narrow-Oblique': 'uhvro8an', 'Helvetica-Narrow-Bold': 'uhvb8an',
  'Helvetica-Narrow-BoldOblique': 'uhvbo8an',
  'Courier': 'ucrr8a', 'Courier-Oblique': 'ucrro8a', 'Courier-Bold': 'ucrb8a', 'Courier-BoldOblique': 'ucrbo8a',
  'AvantGarde-Book': 'uagk8a', 'AvantGarde-BookOblique': 'uagko8a', 'AvantGarde-Demi': 'uagd8a',
  'AvantGarde-DemiOblique': 'uagdo8a',
  'Bookman-Light': 'ubkl8a', 'Bookman-LightItalic': 'ubkli8a', 'Bookman-Demi': 'ubkd8a', 'Bookman-DemiItalic': 'ubkdi8a',
  'NewCenturySchlbk-Roman': 'uncr8a', 'NewCenturySchlbk-Italic': 'uncri8a', 'NewCenturySchlbk-Bold': 'uncb8a',
  'NewCenturySchlbk-BoldItalic': 'uncbi8a',
  'Palatino-Roman': 'uplr8a', 'Palatino-Italic': 'uplri8a', 'Palatino-Bold': 'uplb8a', 'Palatino-BoldItalic': 'uplbi8a',
  'ZapfChancery-MediumItalic': 'uzcmi8a', 'ZapfDingbats': 'uzdr', 'Symbol': 'usyr',
};

/**
 * Map lines for the Base 35 fonts, with the Type 1 file each is downloaded
 * from. Without them pdfTeX stops with "Font ptmr8r not found" at the end
 * of an otherwise good run, on any document that sets Times.
 */
function base35Map(chosen) {
  const dvips35 = chosen.get('dvips35.map');
  if (!dvips35) {
    log('note: dvips35.map is not in the tree, so Base 35 fonts (Times, Helvetica, Courier) are not mapped');
    return '';
  }
  const out = [];
  let unmapped = 0;
  for (const line of fs.readFileSync(dvips35.file, 'utf8').split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 2 || line.startsWith('%') || line.includes('.pfb')) continue;
    const stem = URW[fields[1]];
    if (stem && chosen.has(stem + '.pfb')) out.push(`${line.trim()} <${stem}.pfb`);
    else unmapped++;
  }
  log(`Base 35 fonts: ${out.length} mapped${unmapped ? `, ${unmapped} without a Type 1 file in the tree` : ''}`);
  return out.join('\n');
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

// language.dat for the format: Knuth's US English (\language0, which must
// stay first) plus the English variants from hyphen-english. Every other
// language is left out: each adds patterns to the format file that every
// user would download, and babel falls back to no hyphenation with a
// warning for a language without patterns.
function languageDat(lock) {
  const lines = [
    'english hyphen.tex', '=usenglish', '=USenglish', '=american',
    'dumylang dumyhyph.tex', 'nohyphenation zerohyph.tex',
  ];
  for (const e of lock.hyphenation) {
    const name = e.match(/name=(\S+)/)?.[1];
    const file = e.match(/\bfile=(\S+)/)?.[1];
    const syn = e.match(/synonyms=(\S+)/)?.[1];
    if (!name || !file) continue;
    lines.push(`${name} ${file}`);
    for (const s of (syn || '').split(',').filter(Boolean)) lines.push(`=${s}`);
  }
  return lines.join('\n') + '\n';
}

async function build() {
  if (!fs.existsSync(LOCK)) throw new Error('no lock file: run with --update-lock first');
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  const patcher = fs.readFileSync(path.join(root, 'scripts', 'texlive', 'patch-engine.mjs'));
  // The build script itself is an input: how files are chosen and the maps are
  // made changes the tree as much as the lock does.
  const builder = fs.readFileSync(path.join(root, 'scripts', 'fetch-texlive.mjs'));
  const version = sha256(Buffer.concat([Buffer.from(JSON.stringify(lock)), patcher, builder])).slice(0, 16);

  const manifestPath = path.join(outDir, 'manifest.json');
  if (!flag('--force') && fs.existsSync(manifestPath)) {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (m.version === version) { log(`up to date (${version}) in ${outDir}`); return; }
  }

  const t0 = Date.now();
  const work = path.join(cacheDir, 'build');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });

  // 1. The engine, patched.
  const zip = await download(lock.engine.url, lock.engine.sha256, 'swiftlatex-v20022022.zip');
  const engine = unzip(zip, lock.engine.files);
  const stage = path.join(work, 'out');
  fs.mkdirSync(path.join(stage, 'engine'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'pdftex'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'engine', 'swiftlatexpdftex.js'), patchEngine(engine['swiftlatexpdftex.js'].toString('utf8')));
  fs.writeFileSync(path.join(stage, 'engine', 'swiftlatexpdftex.wasm'), engine['swiftlatexpdftex.wasm']);

  // 2. The TeX packages, unpacked and flattened.
  const unpack = path.join(work, 'unpack');
  const names = Object.keys(lock.packages).sort();
  const chosen = new Map(); // basename -> { file, rank }
  let clashes = 0;
  for (const n of names) {
    const buf = await download(`archive/${n}.tar.xz`, lock.packages[n].sha256, `${n}.tar.xz`);
    const dest = path.join(unpack, n);
    fs.mkdirSync(dest, { recursive: true });
    // Through stdin and the working directory, so no path reaches tar:
    // GNU tar reads "C:\..." as a remote host.
    run(systemTar, ['-xJf', '-'], { cwd: dest, input: buf });
    // Most archives hold tex/, fonts/ ... at their top level, but TeX
    // Live's core packages (pdftex, with glyphtounicode.tex which the
    // format loads) are rooted at texmf-dist/ instead.
    const treeRoot = fs.existsSync(path.join(dest, 'texmf-dist')) ? path.join(dest, 'texmf-dist') : dest;
    SUBTREES.forEach((sub, rank) => {
      for (const file of walkFiles(path.join(treeRoot, ...sub.split('/')))) {
        const base = path.basename(file);
        // Dotfiles are never served (relay/server.mjs refuses them), and a
        // name with a slash-like character could not be looked up.
        if (base.startsWith('.') || /[\\/]/.test(base)) continue;
        const prev = chosen.get(base);
        if (prev) {
          clashes++;
          if (prev.rank <= rank) continue;
        }
        chosen.set(base, { file, rank });
      }
    });
  }
  for (const [base, { file }] of chosen) fs.copyFileSync(file, path.join(stage, 'pdftex', base));

  // 3. Files tlmgr and updmap would generate on an installed system.
  // A map whose package was skipped (pdftex's dummy-space.map comes with
  // the pdftex binary package) is left out with a note.
  const mapText = lock.maps.map((m) => {
    const hit = chosen.get(m);
    if (!hit) { log(`note: font map ${m} is not in the tree, left out of pdftex.map`); return ''; }
    return fs.readFileSync(hit.file, 'utf8');
  }).join('\n');
  // The Base 35 PostScript fonts (Times, Helvetica, Courier, ...), which
  // psnfss, IEEEtran and most publisher classes use as ptmr8r, phvr8r and
  // so on. A TeX Live install gets these entries from updmap's
  // pdftex_dl14.map; here they are derived the same way: dvips35.map names
  // each font, and the URW maps in the tree say which .pfb carries it.
  fs.writeFileSync(path.join(stage, 'pdftex', 'pdftex.map'), GENERATED_HEADER + mapText + '\n' + base35Map(chosen));
  fs.writeFileSync(path.join(stage, 'pdftex', 'language.dat'), GENERATED_HEADER + languageDat(lock));
  for (const generated of ['pdftex.map', 'language.dat']) chosen.set(generated, { rank: -1 });

  const writeIndex = () => {
    const files = fs.readdirSync(path.join(stage, 'pdftex')).sort();
    fs.writeFileSync(path.join(stage, 'index.json'), JSON.stringify({ files }));
    return files;
  };
  writeIndex();

  // 4. The format, built by the engine that will load it.
  log('building the LaTeX format…');
  const tf = Date.now();
  const eng = await startNodeEngine({ treeDir: stage });
  const r = await eng.call({ cmd: 'compileformat' });
  if (r.result !== 'ok') {
    throw new Error('format build failed:\n' + String(r.log).slice(-3000));
  }
  const fmt = Buffer.from(r.pdf);
  fs.writeFileSync(path.join(stage, 'pdftex', 'swiftlatexpdftex.fmt'), fmt);
  const formatSeconds = (Date.now() - tf) / 1000;
  const files = writeIndex();

  // 5. Manifest and licenses.
  let bytes = 0;
  for (const f of files) bytes += fs.statSync(path.join(stage, 'pdftex', f)).size;
  const manifest = {
    version,
    texlive: lock.texlive,
    engine: 'SwiftLaTeX pdfTeX 1.40.21 (release v20022022, patched for Papyr)',
    format: 'swiftlatexpdftex.fmt',
    formatBytes: fmt.length,
    engineBytes: fs.statSync(path.join(stage, 'engine', 'swiftlatexpdftex.wasm')).size
      + fs.statSync(path.join(stage, 'engine', 'swiftlatexpdftex.js')).size,
    files: files.length,
    treeBytes: bytes,
    packages: names.length,
  };
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  const lic = [
    'TeX files served by this Papyr install for in-browser compiling (#35).',
    '',
    'Engine: SwiftLaTeX pdfTeX (AGPL-3.0), release v20022022,',
    `  ${lock.engine.url}`,
    '  source: https://github.com/SwiftLaTeX/SwiftLaTeX; the patch applied to its',
    '  worker script is scripts/texlive/patch-engine.mjs in the Papyr source.',
    '',
    `TeX Live ${lock.texlive} (tlnet-final) packages, with their catalogue licenses:`,
    ...names.map((n) => `  ${n}: ${lock.packages[n].license}`),
    '',
    'Each package\'s own license text is in its files; see https://ctan.org/pkg/<name>.',
    '',
    'Every file under pdftex/ is a TeX Live file copied unmodified, except the',
    'files Papyr generated, which are not TeX Live\'s own:',
    ...GENERATED_FILES.map((f) => `  ${f}`),
    '',
    'Full licence texts and the engine\'s source offer: /THIRD_PARTY_LICENSES.txt',
    'and /source/README.txt on this server.',
  ].join('\n');
  fs.writeFileSync(path.join(stage, 'LICENSES.txt'), lic + '\n');
  fs.writeFileSync(path.join(stage, 'licenses.json'), JSON.stringify({
    engine: {
      name: 'SwiftLaTeX pdfTeX (pdfTeX 1.40.21 with BibTeX, built with Emscripten)',
      release: 'v20022022',
      license: 'AGPL-3.0',
      url: lock.engine.url,
      sha256: lock.engine.sha256,
      source: lock.engine.source,
      patchedFile: 'engine/swiftlatexpdftex.js',
    },
    texlive: lock.texlive,
    packages: Object.fromEntries(names.map((n) => [n, lock.packages[n].license])),
    generated: GENERATED_FILES,
  }, null, 1) + '\n');

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  try {
    fs.renameSync(stage, outDir);
  } catch (e) {
    // The cache and the output can be on different devices (a Docker cache
    // mount, or --out on another drive), and rename cannot cross them.
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(stage, outDir, { recursive: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
  fs.rmSync(work, { recursive: true, force: true });
  log(`${names.length} packages, ${files.length} files (${(bytes / 2 ** 20).toFixed(1)} MiB), ` +
    `${clashes} basename clashes resolved, format ${(fmt.length / 2 ** 20).toFixed(1)} MiB built in ${formatSeconds}s`);
  log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s → ${outDir}`);
}

/**
 * The engine's Corresponding Source and Papyr's change to it, for the image
 * to serve next to Papyr's own source (#35). The source is the tagged
 * archive from the official repository, checked against its pinned SHA-256
 * and copied as is. The patch archive holds the upstream script, the
 * script as served, and the patch script that turns one into the other.
 */
async function writeSource(dir) {
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  fs.mkdirSync(dir, { recursive: true });
  const src = await download(lock.engine.source.url, lock.engine.source.sha256, 'swiftlatex-v20022022-source.tar.gz');
  fs.writeFileSync(path.join(dir, 'swiftlatex-v20022022-source.tar.gz'), src);

  const zip = await download(lock.engine.url, lock.engine.sha256, 'swiftlatex-v20022022.zip');
  const upstream = unzip(zip, lock.engine.files)['swiftlatexpdftex.js'].toString('utf8');
  const work = path.join(cacheDir, 'patch-archive');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'swiftlatexpdftex.js.upstream'), upstream);
  fs.writeFileSync(path.join(work, 'swiftlatexpdftex.js'), patchEngine(upstream));
  fs.copyFileSync(path.join(root, 'scripts', 'texlive', 'patch-engine.mjs'), path.join(work, 'patch-engine.mjs'));
  // Through stdout and gzip in Node, so no path reaches tar (see build()).
  const tarball = run(systemTar, ['-cf', '-', 'swiftlatexpdftex.js.upstream', 'swiftlatexpdftex.js', 'patch-engine.mjs'], { cwd: work });
  fs.writeFileSync(path.join(dir, 'papyr-engine-patch.tar.gz'), zlib.gzipSync(tarball, { level: 9 }));
  fs.rmSync(work, { recursive: true, force: true });
  fs.copyFileSync(path.join(root, 'scripts', 'texlive', 'SOURCE-README.txt'), path.join(dir, 'README.txt'));
  log(`engine source offer written to ${dir}`);
}

if (flag('--update-lock')) await updateLock();
else {
  await build();
  if (opt('--source-out', '')) await writeSource(path.resolve(opt('--source-out', '')));
}
