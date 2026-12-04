#!/usr/bin/env node
// End-to-end run of a self-hosted Papyr (#92): builds the web app as the
// Docker image does, serves it from the relay, optionally starts a local
// llama.cpp model for the AI features, and runs e2e-selfhost/ in headless
// Chromium.
//
//   PAPYR_E2E_DIR=C:/papyr-e2e                 where everything this run writes goes
//   PAPYR_EXAMPLES=docs/example                PDFs to import (all *.pdf in it)
//   PAPYR_LLAMA_SERVER=.../llama-server.exe    optional: start this, CPU only
//   PAPYR_LLAMA_MODEL=.../model.gguf           ...with this model
//   PAPYR_LOCAL_AI_URL=http://127.0.0.1:8081   optional: use a server already running
//   PAPYR_TEXLIVE_DIR=<dir>                    a tree already built by
//                                              scripts/fetch-texlive.mjs, copied in
//                                              instead of building one (#35)
//   TEXLIVE_CACHE=<dir>                        where fetch-texlive keeps downloads
//
// Without a local AI server the AI tests are skipped, and the run says so.

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
const outDir = path.resolve(process.env.PAPYR_E2E_DIR || path.join(root, 'test-results', 'selfhost'));
const examples = path.resolve(process.env.PAPYR_EXAMPLES || path.join(root, 'docs', 'example'));
const LLAMA_PORT = 8081;

function run(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    // npm and npx need a shell on Windows; node itself does not, and a shell
    // would mangle arguments such as -g "a|b".
    const shell = process.platform === 'win32' && cmd !== process.execPath;
    const child = spawn(cmd, args, { cwd: root, stdio: 'inherit', shell, env: { ...process.env, ...env } });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });
}

async function waitFor(url, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up within ${ms / 1000}s`);
}

mkdirSync(outDir, { recursive: true });
// Fresh relay storage every run; the build and reports are overwritten.
rmSync(path.join(outDir, 'relay-data'), { recursive: true, force: true });
console.log(`[e2e] artifacts in ${outDir}`);
console.log(`[e2e] example PDFs from ${examples}`);

// With PAPYR_E2E_URL the run targets an install that is already up (the
// Docker image, say), so there is nothing to build.
if (!process.env.PAPYR_E2E_URL) {
  await run('npx', ['vite', 'build', '--outDir', path.join(outDir, 'dist'), '--emptyOutDir'], {
    VITE_SELF_HOSTED: '1',
    VITE_RELAY_URL: 'same-origin',
  });
  // The in-browser TeX engine and tree go next to the build, where the
  // Dockerfile puts them (#35). A prebuilt tree is copied; otherwise the
  // pinned fetch runs (it skips work when its cache is current).
  const texOut = path.join(outDir, 'dist', 'texlive');
  const prebuilt = process.env.PAPYR_TEXLIVE_DIR;
  if (prebuilt) {
    if (!existsSync(path.join(prebuilt, 'manifest.json'))) throw new Error(`${prebuilt} is not a built TeX tree (no manifest.json)`);
    cpSync(prebuilt, texOut, { recursive: true });
  } else {
    await run(process.execPath, [path.join(root, 'scripts', 'fetch-texlive.mjs'), '--out', texOut]);
  }
}

let llama = null;
let aiUrl = process.env.PAPYR_LOCAL_AI_URL || '';
if (!aiUrl && process.env.PAPYR_LLAMA_SERVER && process.env.PAPYR_LLAMA_MODEL) {
  // -ngl 0: no layers on a GPU. The test is about the plumbing, not speed.
  llama = spawn(process.env.PAPYR_LLAMA_SERVER, [
    '-m', process.env.PAPYR_LLAMA_MODEL, '--host', '127.0.0.1', '--port', String(LLAMA_PORT),
    '-ngl', '0', '-c', '8192', '--no-webui',
  ], { stdio: 'ignore' });
  aiUrl = `http://127.0.0.1:${LLAMA_PORT}`;
  await waitFor(`${aiUrl}/health`, 120000);
  console.log(`[e2e] llama-server (CPU) up at ${aiUrl}`);
}
if (!aiUrl) console.log('[e2e] no local AI server configured: AI tests will be skipped');

try {
  // Node runs Playwright's CLI directly, without a shell, so test-name
  // patterns such as -g "a|b" reach it intact.
  const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');
  await run(process.execPath, [cli, 'test', '-c', 'playwright.selfhost.config.ts', ...process.argv.slice(2)], {
    PAPYR_E2E_DIR: outDir,
    PAPYR_EXAMPLES: examples,
    PAPYR_LOCAL_AI_URL: aiUrl,
  });
} finally {
  llama?.kill();
}
