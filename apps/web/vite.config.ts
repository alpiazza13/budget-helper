// Vite dev server and build for the web app (ARCHITECTURE §1, §7).
// Locally the browser talks only to this server: `/api` is passed through to the API (`pnpm dev:api`, 8787),
// so the session cookie, the sign-in callback and the app share one origin (APP_BASE_URL=http://localhost:5173).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The local API's port: 8787, or 8787 + 10 × slot in a worktree with a `.worktree-slot` file (ADR-0033; the same
 * formula as `slotPorts` in scripts/lib/worktree.ts, which writes `API_PORT` into the worktree's `.env`).
 */
function slotApiPort(): number {
  const file = resolve(import.meta.dirname, '..', '..', '.worktree-slot');
  const slot = existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0;
  return 8787 + 10 * (Number.isInteger(slot) && slot >= 0 && slot <= 9 ? slot : 0);
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: 'localhost',
    port: 5173,
    // The OAuth redirect URI names this port: never silently move to another one.
    strictPort: true,
    // `pnpm e2e` points this at the e2e API (8788) and runs Vite on 5174 (apps/web/e2e/playwright.config.ts).
    // In a worktree, the slot's own API (ADR-0033).
    proxy: { '/api': { target: process.env['API_PROXY_TARGET'] ?? `http://127.0.0.1:${String(slotApiPort())}` } },
  },
  // `tsc -b` writes type-checked output to dist/; the site itself goes to dist/site (deployed in Stage 9).
  // One bundle (~600 kB, ~185 kB gzipped) is fine for a private app behind a login; no code splitting yet.
  build: { outDir: 'dist/site', emptyOutDir: true, chunkSizeWarningLimit: 800 },
});
