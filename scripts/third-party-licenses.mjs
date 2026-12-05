#!/usr/bin/env node
// Writes dist/THIRD_PARTY_LICENSES.txt: name, version, license and the full
// license/notice text of every production dependency the web build bundles
// or ships, plus the relay's runtime dependencies (#101).
//
// Why: the minified bundles drop the MIT headers, and the fonts (OFL-1.1),
// KaTeX (MIT), material-symbols and pdfjs-dist (Apache-2.0) are shipped
// without their license text. Those licenses require the notice to travel
// with the copy, so it is generated from what is actually installed.
//
// The set of packages is the closure of package.json "dependencies" (and
// relay/package.json "dependencies") through package-lock.json, so dev-only
// tooling (vite, vitest, playwright) is not listed. Dependency-free so it
// runs right after `vite build` in the Docker image.
//
//   node scripts/third-party-licenses.mjs [outFile]

import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { texliveSection } from './texlive/licenses-section.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.resolve(process.argv[2] || path.join(repo, 'dist', 'THIRD_PARTY_LICENSES.txt'));

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.-].*)?$/i;

/** Resolve the closure of a project's production dependencies via its lockfile. */
function collect(projectDir) {
  const lockPath = path.join(projectDir, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const packages = lock.packages || {};
  const root = packages[''] || {};
  const found = new Map(); // lockfile key -> entry

  // npm's resolution: look in <from>/node_modules/<name>, then walk up.
  const resolve = (fromKey, name) => {
    let base = fromKey;
    for (;;) {
      const key = (base ? `${base}/` : '') + `node_modules/${name}`;
      if (packages[key]) return key;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/');
      base = i === -1 ? '' : base.slice(0, i);
    }
  };

  const visit = (fromKey, deps) => {
    for (const name of Object.keys(deps || {})) {
      const key = resolve(fromKey, name);
      if (!key) {
        // An optional dependency for another platform is absent from the lock.
        continue;
      }
      if (found.has(key)) continue;
      const entry = packages[key];
      if (entry.dev) continue;
      // Optional packages for other platforms (esbuild/rollup-style binaries)
      // are in the lock but not installed, and so are not shipped either.
      if (entry.optional && !existsSync(path.join(projectDir, key))) continue;
      found.set(key, entry);
      visit(key, { ...entry.dependencies, ...entry.optionalDependencies });
    }
  };
  visit('', root.dependencies);

  return [...found].map(([key, entry]) => {
    const dir = path.join(projectDir, key);
    let pkg = {};
    try { pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { /* not installed */ }
    const name = pkg.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const license = entry.license || licenseOf(pkg) || 'UNKNOWN';
    let texts = [];
    if (existsSync(dir)) {
      texts = readdirSync(dir)
        .filter((f) => LICENSE_FILE.test(f))
        .sort()
        .map((f) => ({ file: f, text: readFileSync(path.join(dir, f), 'utf8').trim() }));
    }
    return { name, version: entry.version || pkg.version || '?', license, installed: existsSync(dir), texts };
  });
}

function licenseOf(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && pkg.license.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type || l).join(' OR ');
  return '';
}

const groups = [
  ['Web app (bundled into the served JavaScript, CSS, fonts and workers)', collect(repo)],
];
if (existsSync(path.join(repo, 'relay', 'node_modules'))) {
  groups.push(['Legacy Node.js relay server (relay/node_modules)', collect(path.join(repo, 'relay'))]);
}

const missing = [];
let out = 'Papyr: third-party software notices\n'
  + '====================================\n\n'
  + 'Papyr itself is licensed under AGPL-3.0-only (see LICENSE.txt). It includes\n'
  + 'the following third-party packages, each under its own license, reproduced\n'
  + 'below as shipped by the package.\n';

for (const [title, list] of groups) {
  list.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  out += `\n\n${'#'.repeat(78)}\n# ${title}: ${list.length} packages\n${'#'.repeat(78)}\n`;
  for (const p of list) {
    out += `\n${'-'.repeat(78)}\n${p.name}@${p.version}\nLicense: ${p.license}\n`;
    if (p.texts.length === 0) {
      out += '\n(No license file is included in this package; its package.json declares the license above.)\n';
      if (!p.installed) missing.push(`${p.name}@${p.version} (not installed)`);
    }
    for (const t of p.texts) out += `\n--- ${t.file} ---\n\n${t.text}\n`;
  }
}

// The TeX engine and the TeX Live files served from /texlive/ (#35), when
// this build has them: the engine's AGPL notice and source offer, the
// licence of each package and the full text of each distinct licence.
const texliveInfo = path.join(path.dirname(outFile), 'texlive', 'licenses.json');
let texliveCount = 0;
if (existsSync(texliveInfo)) {
  const info = JSON.parse(readFileSync(texliveInfo, 'utf8'));
  const { text, unknown } = texliveSection(info, path.join(repo, 'scripts', 'texlive', 'licenses'));
  if (unknown.length) {
    // A new licence identifier means a package was added whose licence text
    // is not here. Shipping it without the text would be the failure this
    // file exists to prevent.
    console.error(`third-party-licenses: no licence text for TeX Live identifier(s): ${unknown.join(', ')}\n`
      + 'Add the text to scripts/texlive/licenses/ and map it in scripts/texlive/licenses-section.mjs.');
    process.exit(1);
  }
  out += text;
  texliveCount = Object.keys(info.packages).length;
}

mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, out);
const total = groups.reduce((n, [, l]) => n + l.length, 0);
console.log(`third-party-licenses: ${total} packages${texliveCount ? ` + the TeX engine and ${texliveCount} TeX Live packages` : ''} -> ${path.relative(process.cwd(), outFile)}`);
// A dependency that is in the lock but not installed means the notices were
// generated from a different tree than the one being shipped: fail loudly.
if (missing.length) {
  console.error(`third-party-licenses: not installed:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
