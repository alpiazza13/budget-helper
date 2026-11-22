/**
 * `pnpm fixtures:capture --query "<gmail query>" --into <name> [--limit 5] [--env <path>]`
 *
 * Saves up to `limit` messages matching a Gmail search from the budget inbox into the gitignored
 * `fixtures-raw/<name>/` as `<id>.eml` (raw RFC 822) + `<id>.json` (`{ internalDate }`). Read-only: only GET calls.
 * Searches include Trash. A query starting with `-` must be written `--query="-from:…"`.
 * Prints message IDs and counts, never subjects, senders or content. Next step: `pnpm fixtures:scrub`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, readEnvFile } from './lib/env-file.js';
import { getRawMessage, listMessageIds } from './lib/gmail-read.js';
import { refreshAccessToken } from './lib/google-oauth.js';

const MAX_LIMIT = 50;

const { values } = parseArgs({
  options: {
    query: { type: 'string' },
    into: { type: 'string' },
    limit: { type: 'string', default: '5' },
    env: { type: 'string' },
  },
});

const limit = Number(values.limit);
if (!values.query || !values.into || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
  console.error(`Usage: pnpm fixtures:capture --query "<gmail query>" --into <name> [--limit 1-${MAX_LIMIT}]`);
  process.exit(1);
}
if (!/^[a-z0-9][a-z0-9-]*$/.test(values.into)) {
  console.error('--into must be lowercase letters, digits and dashes (e.g. venmo, wellsfargo-card).');
  process.exit(1);
}

const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
const env = readEnvFile(envPath);
const clientId = env?.GMAIL_OAUTH_CLIENT_ID?.trim();
const clientSecret = env?.GMAIL_OAUTH_CLIENT_SECRET?.trim();
const refreshToken = env?.GMAIL_REFRESH_TOKEN?.trim();
if (!clientId || !clientSecret || !refreshToken) {
  console.error(
    'GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET and GMAIL_REFRESH_TOKEN must be set. Run `pnpm gmail:authorize` (docs/SETUP.md §3).',
  );
  process.exit(1);
}

try {
  const accessToken = await refreshAccessToken({ clientId, clientSecret }, refreshToken);
  const ids = await listMessageIds(accessToken, values.query, limit);
  const outDir = join(REPO_ROOT, 'fixtures-raw', values.into);
  mkdirSync(outDir, { recursive: true });
  for (const id of ids) {
    const { raw, internalDate } = await getRawMessage(accessToken, id);
    writeFileSync(join(outDir, `${id}.eml`), raw);
    writeFileSync(join(outDir, `${id}.json`), `${JSON.stringify({ internalDate })}\n`);
    console.log(`saved ${id}`);
  }
  console.log(
    `\n${ids.length} message(s) saved to fixtures-raw/${values.into}/ (gitignored). Next: pnpm fixtures:scrub`,
  );
} catch (e) {
  console.error(`Capture failed: ${(e as Error).message}`);
  process.exit(1);
}
