import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: 'html',
  timeout: 60_000,
  use: {
    baseURL: 'http://localhost:1420',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:1420',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    // These tests drive the app behind the web sign-in gate, which the
    // hosted build shows to everyone without an account (#97). The gate has
    // its own unit tests. A dev server you already have running on :1420 is
    // reused as is, so start it the same way.
    env: { VITE_SELF_HOSTED: '1' },
  },
});
