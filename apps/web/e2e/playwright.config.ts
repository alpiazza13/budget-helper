// Playwright e2e (`pnpm e2e`, ARCHITECTURE §10, ADR-0022): the web app on Vite (port 5174, so it never collides
// with `pnpm dev` on 5173) against the e2e API (`apps/api/src/e2e/server.ts`, port 8788: in-memory fakes, synthetic
// seed, NODE_ENV=test). Chromium only, one worker: the specs share one API and reset it before each test.
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const API_URL = 'http://127.0.0.1:8788';
const WEB_URL = 'http://localhost:5174';
const CI = process.env['CI'] !== undefined;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI ? [['list'], ['html', { open: 'never', outputFolder: resolve(REPO_ROOT, '.data/e2e/report') }]] : 'list',
  outputDir: resolve(REPO_ROOT, '.data/e2e/results'),
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm exec tsx apps/api/src/e2e/server.ts',
      cwd: REPO_ROOT,
      url: `${API_URL}/api/health`,
      reuseExistingServer: !CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'pnpm --filter @budget-helper/web exec vite --port 5174',
      cwd: REPO_ROOT,
      url: WEB_URL,
      env: { API_PROXY_TARGET: API_URL },
      reuseExistingServer: !CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
