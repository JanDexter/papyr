#!/usr/bin/env node
/**
 * Drives the real desktop app (Tauri + WebView2) end to end on Windows.
 *
 *   npm run tauri build -- --debug --no-bundle     # once, builds papyr.exe
 *   node scripts/e2e-desktop.mjs [playwright args]
 *
 * Environment:
 *   PAPYR_E2E_DIR=C:/papyr-e2e          where everything this run writes goes
 *   PAPYR_DESKTOP_EXE=<path>            default src-tauri/target/debug/papyr-app.exe
 *   PAPYR_EXAMPLES=<dir>                PDFs to import, default docs/example
 *   PAPYR_LLAMA_SERVER / PAPYR_LLAMA_MODEL   start llama-server CPU-only for AI
 *   PAPYR_LOCAL_AI_URL=<url>            or use a model server that is already up
 *
 * The app keeps its database and WebView storage in fixed per-user folders
 * (%APPDATA% and %LOCALAPPDATA%\com.papyr.app). The run moves any existing
 * ones aside, so the test starts empty and never touches real data, and puts
 * them back afterwards, also on failure or Ctrl+C. The folders the test made
 * are kept under PAPYR_E2E_DIR/desktop for inspection.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.env.PAPYR_E2E_DIR || path.join(root, 'test-results', 'selfhost'));
const deskDir = path.join(outDir, 'desktop');
const workspaceExe = path.join(root, 'target', 'debug', 'papyr-app.exe');
const legacyExe = path.join(root, 'src-tauri', 'target', 'debug', 'papyr-app.exe');
const exe = path.resolve(
  process.env.PAPYR_DESKTOP_EXE || (existsSync(workspaceExe) || !existsSync(legacyExe) ? workspaceExe : legacyExe),
);
const RELAY_PORT = 8899;
const LLAMA_PORT = 8081;

if (process.platform !== 'win32') {
  console.error('[e2e-desktop] Windows only: it drives WebView2 over CDP.');
  process.exit(1);
}
if (!existsSync(exe)) {
  console.error(`[e2e-desktop] no app at ${exe}. Build it: npm run tauri build -- --debug --no-bundle`);
  process.exit(1);
}

const appDirs = [
  path.join(process.env.APPDATA, 'com.papyr.app'),
  path.join(process.env.LOCALAPPDATA, 'com.papyr.app'),
];
const aside = d => `${d}.e2e-aside`;

for (const d of appDirs) {
  if (existsSync(aside(d))) {
    console.error(`[e2e-desktop] ${aside(d)} exists: an earlier run did not restore it. Move it back to ${d} first.`);
    process.exit(1);
  }
}

const children = [];
let restored = false;

function killApp() {
  spawnSync('taskkill', ['/IM', path.basename(exe), '/T', '/F'], { stdio: 'ignore' });
}

/** Renames with retries: WebView2 lets go of its files a moment after exit. */
function move(from, to) {
  for (let i = 0; i < 40; i++) {
    try { renameSync(from, to); return; } catch (e) {
      if (i === 39) throw e;
      spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 250']);
    }
  }
}

function restore() {
  if (restored) return;
  restored = true;
  killApp();
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
  for (const d of appDirs) {
    if (existsSync(d)) {
      const keep = path.join(deskDir, `appdata-${path.basename(path.dirname(d))}`);
      rmSync(keep, { recursive: true, force: true });
      try { move(d, keep); } catch (e) { console.error(`[e2e-desktop] could not move test data ${d}: ${e.message}`); }
    }
    if (existsSync(aside(d))) {
      move(aside(d), d);
      console.log(`[e2e-desktop] restored ${d}`);
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restore(); process.exit(130); });

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${url}`);
}

let status = 1;
try {
  killApp();
  mkdirSync(deskDir, { recursive: true });
  for (const d of appDirs) if (existsSync(d)) { move(d, aside(d)); console.log(`[e2e-desktop] set aside ${d}`); }

  // The relay for secure links. It also serves the self-hosted web build,
  // when there is one, so a browser guest can open the desktop's links.
  rmSync(path.join(deskDir, 'relay-data'), { recursive: true, force: true });
  const staticDir = path.join(outDir, 'dist');
  const relay = spawn(process.execPath, [path.join(root, 'relay', 'server.mjs')], {
    stdio: 'inherit',
    env: {
      ...process.env, PORT: String(RELAY_PORT), HOST: '127.0.0.1',
      DATA_DIR: path.join(deskDir, 'relay-data'),
      STATIC_DIR: existsSync(path.join(staticDir, 'index.html')) ? staticDir : '',
    },
  });
  children.push(relay);
  await waitFor(`http://127.0.0.1:${RELAY_PORT}/healthz`, 20_000);

  let aiUrl = process.env.PAPYR_LOCAL_AI_URL || '';
  if (!aiUrl && process.env.PAPYR_LLAMA_SERVER && process.env.PAPYR_LLAMA_MODEL) {
    const llama = spawn(process.env.PAPYR_LLAMA_SERVER, [
      '-m', process.env.PAPYR_LLAMA_MODEL, '--host', '127.0.0.1', '--port', String(LLAMA_PORT),
      '-ngl', '0', '-c', '4096', '-t', '4',
    ], { stdio: 'ignore' });
    children.push(llama);
    await waitFor(`http://127.0.0.1:${LLAMA_PORT}/health`, 120_000);
    aiUrl = `http://127.0.0.1:${LLAMA_PORT}`;
    console.log(`[e2e-desktop] llama-server (CPU) up at ${aiUrl}`);
  }

  // Node runs Playwright's CLI directly, without a shell, so test-name
  // patterns such as -g "a|b" reach it intact.
  const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');
  const run = spawnSync(process.execPath, [cli, 'test', '-c', 'playwright.desktop.config.ts', ...process.argv.slice(2)], {
    cwd: root, stdio: 'inherit',
    env: {
      ...process.env,
      PAPYR_E2E_DIR: outDir,
      PAPYR_DESKTOP_EXE: exe,
      PAPYR_LOCAL_AI_URL: aiUrl,
      PAPYR_RELAY_URL: `ws://localhost:${RELAY_PORT}`,
      PAPYR_APPDATA_DIR: appDirs[0],
    },
  });
  status = run.status ?? 1;
} catch (e) {
  console.error('[e2e-desktop]', e);
} finally {
  restore();
}
process.exit(status);
