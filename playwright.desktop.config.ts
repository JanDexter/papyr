import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * The desktop app end to end. Start it with `node scripts/e2e-desktop.mjs`,
 * which sets real app data aside, starts the relay and the model server,
 * and restores everything afterwards. The spec launches papyr.exe itself and
 * attaches to its WebView2 over CDP, so there is no browser or web server
 * here.
 */
const dir = path.resolve(process.env.PAPYR_E2E_DIR || 'test-results/selfhost', 'desktop');

export default defineConfig({
  testDir: './e2e-desktop',
  outputDir: path.join(dir, 'test-results'),
  fullyParallel: false,
  workers: 1,
  timeout: 240_000,
  globalTimeout: 900_000,
  expect: { timeout: 20_000 },
  reporter: [['list'], ['html', { outputFolder: path.join(dir, 'report'), open: 'never' }]],
});
