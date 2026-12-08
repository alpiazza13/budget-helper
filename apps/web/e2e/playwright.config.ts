// Playwright e2e (`pnpm e2e`, ARCHITECTURE §10, ADR-0022): the web app on Vite (port 5174, so it never collides
// with `pnpm dev` on 5173) against the e2e API (`apps/api/src/e2e/server.ts`, port 8788: in-memory fakes, synthetic
// seed, NODE_ENV=test). Chromium only, one worker: the specs share one API and reset it before each test.
// In a worktree both ports move by 10 × slot (ports.ts, ADR-0033).
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { E2E_API_PORT, E2E_WEB_PORT } from './ports.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const API_URL = `http://127.0.0.1:${String(E2E_API_PORT)}`;
const WEB_URL = `http://localhost:${String(E2E_WEB_PORT)}`;
const PORT_ENV = { E2E_API_PORT: String(E2E_API_PORT), E2E_WEB_PORT: String(E2E_WEB_PORT) };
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
      env: PORT_ENV,
      url: `${API_URL}/api/health`,
      reuseExistingServer: !CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `pnpm --filter @budget-helper/web exec vite --port ${String(E2E_WEB_PORT)}`,
      cwd: REPO_ROOT,
      url: WEB_URL,
      env: { API_PROXY_TARGET: API_URL },
      reuseExistingServer: !CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
