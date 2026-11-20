/**
 * `pnpm secrets:gitleaks [--env <path>] [--terms-stdin] [--out <path>]`
 *
 * Writes `.gitleaks.private.toml` (gitignored): the default gitleaks rules plus rules for the
 * private values in `.env` (ADR-0009). CI uses `--terms-stdin` with the PRIVATE_TERMS secret.
 * Prints counts only, never the values.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, readEnvFile } from './lib/env-file.js';
import { buildPrivateGitleaksConfig, termGroupsFromEnv, termGroupsFromList } from './lib/gitleaks-rules.js';

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    'terms-stdin': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});

const out = resolve(values.out ?? resolve(REPO_ROOT, '.gitleaks.private.toml'));

let groups;
if (values['terms-stdin']) {
  groups = termGroupsFromList(readFileSync(0, 'utf8'));
} else {
  const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
  const env = readEnvFile(envPath);
  if (!env) {
    console.error(`No env file at ${envPath}. Copy .env.example to .env first (docs/SETUP.md).`);
    process.exit(1);
  }
  groups = termGroupsFromEnv(env);
}

const result = buildPrivateGitleaksConfig(groups);
writeFileSync(out, result.toml, { mode: 0o600 });
console.log(`Wrote ${out}: ${String(result.ruleCount)} private rule(s), ${String(result.termCount)} term(s).`);
if (result.termCount === 0) {
  console.warn('Warning: no private terms found; only the default gitleaks rules apply.');
}
if (result.yearLikeLast4 > 0) {
  console.warn(
    'Warning: a card last-4 looks like a year (19xx/20xx) and will also match dates. See docs/LOCAL_DEV.md (gitleaks).',
  );
}
