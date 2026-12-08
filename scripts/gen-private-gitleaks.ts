/**
 * `pnpm secrets:gitleaks [--env <path>]... [--terms-stdin] [--out <path>]`
 *
 * Writes `.gitleaks.private.toml` (gitignored): the default gitleaks rules plus rules for the
 * private values and credentials in every local env file (`.env`, `.env.*` except `.env.example`; in a worktree,
 * the main folder's too, ADR-0033; or the given `--env` files). CI uses `--terms-stdin` with the PRIVATE_TERMS secret (ADR-0009).
 * Prints counts only, never the values.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, privateEnvFiles, readEnvFile } from './lib/env-file.js';
import {
  buildPrivateGitleaksConfig,
  termGroupsFromEnv,
  termGroupsFromList,
  type TermGroup,
} from './lib/gitleaks-rules.js';

const { values } = parseArgs({
  options: {
    env: { type: 'string', multiple: true },
    'terms-stdin': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});

const out = resolve(values.out ?? resolve(REPO_ROOT, '.gitleaks.private.toml'));

let groups: TermGroup[];
if (values['terms-stdin']) {
  groups = termGroupsFromList(readFileSync(0, 'utf8'));
} else {
  const files = values.env?.map((f) => resolve(f)) ?? privateEnvFiles();
  if (files.length === 0) {
    console.error('No .env file found. Copy .env.example to .env first (docs/SETUP.md).');
    process.exit(1);
  }
  groups = [];
  for (const file of files) {
    const env = readEnvFile(file);
    if (!env) {
      console.error(`No env file at ${file}.`);
      process.exit(1);
    }
    // Merge per rule id across files (e.g. .env and .env.prod-local hold different spreadsheet IDs).
    for (const g of termGroupsFromEnv(env)) {
      const existing = groups.find((x) => x.id === g.id);
      if (existing) existing.terms.push(...g.terms);
      else groups.push({ ...g, terms: [...g.terms] });
    }
  }
  console.log(`Read ${files.map((f) => basename(f)).join(', ')}.`);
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
