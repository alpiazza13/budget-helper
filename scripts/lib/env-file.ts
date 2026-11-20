import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
