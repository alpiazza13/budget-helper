import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

/** Local env files that may hold private values: `.env` and `.env.*`, except the committed `.env.example`. */
export function localEnvFiles(dir: string = REPO_ROOT): string[] {
  return readdirSync(dir)
    .filter((f) => (f === '.env' || f.startsWith('.env.')) && f !== '.env.example')
    .sort()
    .map((f) => join(dir, f));
}
