// README screenshots (`pnpm screenshots`, LOCAL_DEV "Screenshots"): the e2e setup (playwright.config.ts) with the
// API on the demo seed (`E2E_SEED=demo`, apps/api/src/e2e/demo-seed.ts), running only `screenshots.shots.ts`, which
// writes PNGs to docs/screenshots/. Never part of `pnpm e2e` or CI. Never reuses running servers: a server left by
// `pnpm e2e` has the tests' seed.
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { E2E_API_PORT, E2E_WEB_PORT } from './ports.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const API_URL = `http://127.0.0.1:${String(E2E_API_PORT)}`;
const WEB_URL = `http://localhost:${String(E2E_WEB_PORT)}`;

export default defineConfig({
  testDir: '.',
  testMatch: 'screenshots.shots.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  outputDir: resolve(REPO_ROOT, '.data/e2e/screenshot-results'),
  use: {
    ...devices['Desktop Chrome'],
    baseURL: WEB_URL,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
    timezoneId: 'America/New_York',
    locale: 'en-US',
  },
  webServer: [
    {
      command: 'pnpm exec tsx apps/api/src/e2e/server.ts',
      cwd: REPO_ROOT,
      env: { E2E_API_PORT: String(E2E_API_PORT), E2E_WEB_PORT: String(E2E_WEB_PORT), E2E_SEED: 'demo' },
      url: `${API_URL}/api/health`,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `pnpm --filter @budget-helper/web exec vite --port ${String(E2E_WEB_PORT)}`,
      cwd: REPO_ROOT,
      url: WEB_URL,
      env: { API_PROXY_TARGET: API_URL },
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
