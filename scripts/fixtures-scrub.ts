/**
 * `pnpm fixtures:scrub [--env <path>]`
 *
 * Turns every `fixtures-raw/<group>/<id>.eml` (from `pnpm fixtures:capture`, or downloaded by hand from Gmail) into
 * `packages/domain/test/fixtures/<group>/<case>/{headers.json, body.html, body.txt}` with private values replaced
 * (scripts/lib/scrub.ts). Optional, both gitignored:
 * - `fixtures-raw/scrub-terms.txt` adds terms `.env` doesn't know (friends' names…): `term` or `term => replacement`;
 * - `fixtures-raw/names.txt` maps Gmail IDs to readable case names: `<gmail-id> => <case>`. Unmapped messages are
 *   written to a folder named after the Gmail ID. With every message mapped, re-scrubbing rewrites the committed
 *   fixtures in place, so `git status` shows whether anything changed.
 *
 * A message whose scrubbed output still contains a private value is NOT written. Existing `expected.json` files are
 * kept. Prints paths and rule names only, never content. ALWAYS review the output by eye before committing.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, readEnvFile } from './lib/env-file.js';
import { fixtureName, parseFixtureNames } from './lib/fixture-names.js';
import { scrubConfigFromEnv } from './lib/scrub.js';
import { scrubEml } from './lib/scrub-eml.js';

const RAW_DIR = join(REPO_ROOT, 'fixtures-raw');
const OUT_DIR = join(REPO_ROOT, 'packages/domain/test/fixtures');
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
const env = readEnvFile(envPath);
if (!env) {
  console.error(`No env file at ${envPath}: the scrubber needs your private values to know what to remove.`);
  process.exit(1);
}
if (!existsSync(RAW_DIR)) {
  console.error('Nothing to scrub: fixtures-raw/ does not exist. Run `pnpm fixtures:capture` first.');
  process.exit(1);
}

const termsFile = join(RAW_DIR, 'scrub-terms.txt');
const cfg = scrubConfigFromEnv(env, existsSync(termsFile) ? readFileSync(termsFile, 'utf8') : '');
const namesFile = join(RAW_DIR, 'names.txt');
let names: Map<string, string>;
try {
  names = parseFixtureNames(existsSync(namesFile) ? readFileSync(namesFile, 'utf8') : '');
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const unmapped: string[] = [];

const groups = readdirSync(RAW_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME_RE.test(d.name));
let written = 0;
let refused = 0;
for (const group of groups) {
  const dir = join(RAW_DIR, group.name);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.eml'))) {
    const gmailId = basename(file, '.eml')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');
    const target = fixtureName(group.name, gmailId, names);
    const sidecar = join(dir, `${basename(file, '.eml')}.json`);
    const internalDate = existsSync(sidecar)
      ? (JSON.parse(readFileSync(sidecar, 'utf8')) as { internalDate?: number }).internalDate
      : undefined;
    const label = `${group.name}/${file}`;
    const result = await scrubEml(readFileSync(join(dir, file)), target.id, internalDate, cfg);
    if (!result.ok) {
      refused++;
      console.error(
        'error' in result
          ? `REFUSED ${label}: no usable date`
          : `REFUSED ${label}: private values survived (rules: ${result.survivors.join(', ')}). Add them to fixtures-raw/scrub-terms.txt or fix the scrubber.`,
      );
      continue;
    }
    if (!target.mapped) unmapped.push(`${group.name}/${gmailId}`);
    const out = join(OUT_DIR, group.name, target.folder);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'headers.json'), `${JSON.stringify(result.headers, null, 2)}\n`);
    for (const [name, body] of [
      ['body.html', result.html],
      ['body.txt', result.text],
    ] as const) {
      if (body === undefined) rmSync(join(out, name), { force: true });
      else writeFileSync(join(out, name), body.endsWith('\n') ? body : `${body}\n`);
    }
    written++;
    console.log(`wrote ${relative(REPO_ROOT, out)}/`);
  }
}
console.log(`\n${written} fixture(s) written, ${refused} refused.`);
if (unmapped.length > 0) {
  console.log(
    `${unmapped.length} written under their Gmail ID (not in fixtures-raw/names.txt). Pick a case name for each and add ` +
      '"<gmail-id> => <case-name>" lines, delete those folders, and scrub again.',
  );
}
if (written > 0) console.log('Open every file and check no names, card digits, addresses or personal notes remain.');
process.exit(refused > 0 ? 1 : 0);
