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

/**
 * The repo's `.env`, or a clear error if live tests aren't enabled. Only `LIVE_TESTS` may come from the shell
 * (`LIVE_TESTS=1 pnpm test:live`): every other value, the spreadsheet ID included, comes from `.env` alone, so an
 * exported variable in your terminal can't point live tests somewhere else.
 */
export function liveEnv(): Record<string, string | undefined> {
  let file: Record<string, string | undefined> = {};
  try {
    file = parseEnv(readFileSync(resolve(REPO_ROOT, '.env'), 'utf8'));
  } catch {
    // No .env: the config loaders then report every key as missing.
  }
  const flag = process.env.LIVE_TESTS ?? file.LIVE_TESTS;
  if (flag !== '1') throw new Error('Live tests need LIVE_TESTS=1 (in .env or the environment).');
  return { ...file, LIVE_TESTS: flag };
}

/** A config path from `.env` (relative paths are relative to the repo root, as for the CLIs). */
export function repoPath(path: string): string {
  return resolve(REPO_ROOT, path);
}
