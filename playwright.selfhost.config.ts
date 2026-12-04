import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * Self-hosted end-to-end run (#92). Start it with `npm run test:e2e:selfhost`,
 * which builds the app first; see scripts/e2e-selfhost.mjs. Separate from
 * playwright.config.ts, whose tests run against the Vite dev server.
 */
const dir = path.resolve(process.env.PAPYR_E2E_DIR || 'test-results/selfhost');
const PORT = 8899;
// PAPYR_E2E_URL points the run at an install that is already up, such as
// the Docker image (`docker compose up`), instead of starting relay/server.mjs.
const external = process.env.PAPYR_E2E_URL?.replace(/\/+$/, '');

export default defineConfig({
  testDir: './e2e-selfhost',
  outputDir: path.join(dir, 'test-results'),
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: [['list'], ['html', { outputFolder: path.join(dir, 'report'), open: 'never' }]],
  use: {
    baseURL: external || `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    ignoreHTTPSErrors: true, // the https test runs against Caddy's local CA
    screenshot: 'only-on-failure',
    headless: true,
  },
  webServer: external ? undefined : {
    command: 'node relay/server.mjs',
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      PORT: String(PORT),
      HOST: '127.0.0.1',
      STATIC_DIR: path.join(dir, 'dist'),
      DATA_DIR: path.join(dir, 'relay-data'),
    },
  },
});
