import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * Read a dotenv file into a plain object. Deliberately does NOT touch `process.env`,
 * so private values never leak into child processes or unrelated code.
 */
export function readEnvFile(path: string): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = parseEnv(readFileSync(path, 'utf8'));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Set `key=value` in dotenv text: replaces the first `key=` line (dropping any trailing comment on it) or appends one.
 * Other lines are kept byte for byte. `value` must not need quoting (no whitespace, quotes, `#` or newlines).
 */
export function setEnvValue(text: string, key: string, value: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error('invalid env key');
  if (!/^[^\s"'`#\\]+$/.test(value)) throw new Error('value would need quoting');
  const lines = text.split('\n');
  const prefix = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const index = lines.findIndex((l) => prefix.test(l));
  if (index >= 0) {
    lines[index] = `${key}=${value}`;
    return lines.join('\n');
  }
  const body = text.length === 0 || text.endsWith('\n') ? text : `${text}\n`;
  return `${body}${key}=${value}\n`;
}

/** Local env files that may hold private values: `.env` and `.env.*`, except the committed `.env.example`. */
export function localEnvFiles(dir: string = REPO_ROOT): string[] {
  return readdirSync(dir)
    .filter((f) => (f === '.env' || f.startsWith('.env.')) && f !== '.env.example')
    .sort()
    .map((f) => join(dir, f));
}

/**
 * The main folder of this checkout: `dir` itself there, or the folder a worktree was made from (ADR-0033). Git's
 * common directory is `<main>/.git` in both.
 */
export function mainRepoRoot(dir: string = REPO_ROOT): string {
  return dirname(gitCommonDir(dir));
}

/** Where the dev-sheet lock and slot claims live: inside git's common directory, so every worktree sees them. */
export function sharedLocksDir(dir: string = REPO_ROOT): string {
  return join(gitCommonDir(dir), 'bh-locks');
}

function gitCommonDir(dir: string): string {
  return execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
}

/**
 * The env files whose private values the gitleaks rules must cover: this folder's, plus, in a worktree, the main
 * folder's (its `.env.aws` and others aren't copied into the worktree, but their values must still never be
 * committed from it).
 */
export function privateEnvFiles(dir: string = REPO_ROOT): string[] {
  const main = mainRepoRoot(dir);
  const own = localEnvFiles(dir);
  return resolve(main) === resolve(dir) ? own : [...own, ...localEnvFiles(main)];
}
