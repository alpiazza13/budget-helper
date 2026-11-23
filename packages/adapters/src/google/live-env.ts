/**
 * Test-only: the environment for live tests (`pnpm test:live`, CLAUDE.md rule 3). Reads the repo's `.env` only, never
 * `.env.prod-local` or another file, so a live test can't be pointed at production by a flag. Values are returned
 * to the test, never printed. Not exported from the package.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** `.env` merged under `process.env` (process wins), or a clear error if live tests aren't enabled. */
export function liveEnv(): Record<string, string | undefined> {
  let file: Record<string, string | undefined> = {};
  try {
    file = parseEnv(readFileSync(resolve(REPO_ROOT, '.env'), 'utf8'));
  } catch {
    // No .env: only process.env counts.
  }
  const env = { ...file, ...process.env };
  if (env.LIVE_TESTS !== '1') throw new Error('Live tests need LIVE_TESTS=1 (in .env or the environment).');
  return env;
}

/** A config path from `.env` (relative paths are relative to the repo root, as for the CLIs). */
export function repoPath(path: string): string {
  return resolve(REPO_ROOT, path);
}
