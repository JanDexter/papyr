// Seeds the local Papyr database with the bioinformatics fixture PDFs so the
// library has realistic content for manual UI testing.
//
// Reproduces exactly what the Rust import_pdf command does: copy the file to
// <appdata>/documents/<uuid>.pdf, sha256 it, and insert a documents row.
// Used instead of driving the native file dialog, which can't be automated
// safely. RUN WITH THE APP CLOSED (sqlite WAL + a live connection don't mix).
//
//   node scripts/seed-test-library.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const APPDATA = process.env.APPDATA;
if (!APPDATA) { console.error('APPDATA not set (Windows only)'); process.exit(1); }
const appDir = path.join(APPDATA, 'com.papyr.app');
const dbPath = path.join(appDir, 'papyr.db');
const docsDir = path.join(appDir, 'documents');
const fixtureDir = path.join(process.cwd(), 'test-fixtures', 'bioinformatics-pdfs');

if (!fs.existsSync(dbPath)) {
  console.error(`No database at ${dbPath} — run the app once first.`);
  process.exit(1);
}
fs.mkdirSync(docsDir, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'manifest.json'), 'utf8'));

// Deliberately insert with the same placeholder metadata import_pdf uses
// (title from filename, author "Unknown", current year) so that running
// "Parse" in the UI has something real to correct — that's the whole point
// of the Nova test.
const rows = [];
for (const entry of manifest) {
  const src = path.join(fixtureDir, entry.file);
  const id = crypto.randomUUID();
  const dest = path.join(docsDir, `${id}.pdf`);
  fs.copyFileSync(src, dest);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  rows.push({
    id,
    title: entry.file.replace(/\.pdf$/, ''),
    author: 'Unknown',
    year: new Date().getFullYear(),
    filePath: dest,
    indexedAt: new Date().toISOString(),
    hash,
    expected: entry,
  });
}

const sql = rows.map(r =>
  `INSERT INTO documents (id,title,author,year,file_path,indexed_at,content_hash) VALUES (` +
  `'${r.id}','${r.title.replace(/'/g, "''")}','${r.author}',${r.year},` +
  `'${r.filePath.replace(/\\/g, '\\\\').replace(/'/g, "''")}','${r.indexedAt}','${r.hash}');`
).join('\n');

const sqlFile = path.join(appDir, '_seed.sql');
fs.writeFileSync(sqlFile, sql, 'utf8');

// No sqlite3 CLI on this box; use the app's own rusqlite via a throwaway
// python shim only if available, else print instructions.
try {
  execFileSync('python', ['-c', `
import sqlite3, sys
conn = sqlite3.connect(r'${dbPath}')
conn.executescript(open(r'${sqlFile}', encoding='utf-8').read())
conn.commit()
print('inserted', conn.total_changes, 'rows')
conn.close()
`], { stdio: 'inherit' });
} catch (e) {
  console.error('Failed to write rows:', e.message);
  process.exit(1);
}
fs.unlinkSync(sqlFile);

console.log('\nSeeded documents (placeholder metadata, awaiting Nova parse):');
for (const r of rows) {
  console.log(`  ${r.title.padEnd(30)} hash=${r.hash.slice(0, 12)}…  expects "${r.expected.title.slice(0, 40)}"`);
}
