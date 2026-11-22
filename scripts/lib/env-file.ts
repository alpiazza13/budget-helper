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
