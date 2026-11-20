/**
 * `pnpm config:check [--env <path>]`
 *
 * Validates the env file through the app's zod config schema and prints each key as
 * set / unset (optional) / missing / invalid (<reason>). NEVER prints values.
 * Exit code 1 if anything required is missing or invalid. First step for any config problem.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ENV_KEY_PATTERN, checkConfig, formatStatus, isConfigOk } from '@budget-helper/adapters';
import { REPO_ROOT, readEnvFile } from './lib/env-file.js';

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
const env = readEnvFile(envPath);

if (!env) {
  console.error(`No env file at ${envPath}. Copy .env.example to .env and fill it in (docs/SETUP.md).`);
  process.exit(1);
}

const statuses = checkConfig(env, Object.keys(env));
const width = Math.max(...statuses.map((s) => s.key.length));
for (const s of statuses) console.log(`${s.key.padEnd(width)}  ${formatStatus(s)}`);

// Lines that don't parse as KEY=value can carry values in their "key"; report only how many there are.
const malformed = Object.keys(env).filter((k) => !ENV_KEY_PATTERN.test(k)).length;
if (malformed > 0)
  console.log(`\n${String(malformed)} malformed line(s) ignored (expected KEY=value; contents not shown).`);

const ok = isConfigOk(statuses);
const bad = statuses.filter((s) => s.status === 'missing' || s.status === 'invalid').length;
console.log(ok ? '\nConfig OK.' : `\n${String(bad)} key(s) missing or invalid.`);
process.exit(ok ? 0 : 1);
