/**
 * `pnpm gmail:authorize [--env <path>] [--print]`
 *
 * Loopback OAuth (Desktop client, PKCE) for the budget inbox with scope `gmail.modify` (docs/SETUP.md §3).
 * Opens a browser; sign in AS THE BUDGET INBOX. The resulting refresh token is written straight into the env file
 * as GMAIL_REFRESH_TOKEN, so it never appears in terminal output. `--print` prints it instead (avoid: terminal
 * output can end up in logs or chat transcripts).
 *
 * Refuses to save a token for any account other than GMAIL_ACCOUNT.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, readEnvFile, setEnvValue } from './lib/env-file.js';
import { getProfileEmail } from './lib/gmail-read.js';
import { GMAIL_MODIFY_SCOPE, buildAuthUrl, exchangeCode, pkcePair, randomState } from './lib/google-oauth.js';

const TIMEOUT_MS = 5 * 60_000;

const { values } = parseArgs({ options: { env: { type: 'string' }, print: { type: 'boolean', default: false } } });
const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
const env = readEnvFile(envPath);
if (!env) {
  console.error(`No env file at ${envPath}. Copy .env.example to .env first (docs/SETUP.md §5).`);
  process.exit(1);
}
const clientId = env.GMAIL_OAUTH_CLIENT_ID?.trim();
const clientSecret = env.GMAIL_OAUTH_CLIENT_SECRET?.trim();
const expectedAccount = env.GMAIL_ACCOUNT?.trim().toLowerCase();
if (!clientId || !clientSecret || !expectedAccount) {
  console.error(
    'GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET and GMAIL_ACCOUNT must be set (docs/SETUP.md §2–3). Run `pnpm config:check`.',
  );
  process.exit(1);
}

const { verifier, challenge } = pkcePair();
const state = randomState();

const page = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>Budget Helper</title><p style="font:16px system-ui">${text}</p>`;

const server = createServer();
const timer = setTimeout(() => {
  console.error('Timed out waiting for the browser sign-in.');
  server.close();
  process.exit(1);
}, TIMEOUT_MS);

server.on('request', (req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/') {
      res.writeHead(404).end();
      return;
    }
    const finish = (status: number, message: string, exitCode: number, log: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(page(message));
      (exitCode === 0 ? console.log : console.error)(log);
      clearTimeout(timer);
      server.close();
      process.exitCode = exitCode;
    };
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end();
      return; // stray or forged request: keep waiting for the real callback
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error || !code) {
      const reason = error && /^[a-z_]+$/.test(error) ? error : 'no code';
      finish(400, 'Authorization was not completed. You can close this tab.', 1, `Authorization failed: ${reason}`);
      return;
    }
    try {
      const tokens = await exchangeCode({ clientId, clientSecret }, { code, verifier, redirectUri });
      const account = (await getProfileEmail(tokens.accessToken)).toLowerCase();
      if (account !== expectedAccount) {
        finish(
          400,
          'You signed in with the wrong Google account. Run the command again and pick the budget inbox.',
          1,
          'Signed in as an account other than GMAIL_ACCOUNT. Nothing was saved; run again and sign in as the budget inbox.',
        );
        return;
      }
      if (values.print) {
        console.log(`GMAIL_REFRESH_TOKEN=${tokens.refreshToken}`);
      } else {
        writeFileSync(envPath, setEnvValue(readFileSync(envPath, 'utf8'), 'GMAIL_REFRESH_TOKEN', tokens.refreshToken));
      }
      finish(
        200,
        'Done. Budget Helper can now read the budget inbox. You can close this tab.',
        0,
        values.print
          ? 'Copy the line above into .env, then run `pnpm secrets:gitleaks`.'
          : `GMAIL_REFRESH_TOKEN written to ${envPath}. Now run \`pnpm config:check\` and \`pnpm secrets:gitleaks\`.`,
      );
    } catch (e) {
      finish(500, 'Something went wrong. See the terminal.', 1, `Authorization failed: ${(e as Error).message}`);
    }
  })();
});

let redirectUri = '';
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address() as AddressInfo;
  redirectUri = `http://127.0.0.1:${port}`;
  const url = buildAuthUrl({ clientId, redirectUri, scope: GMAIL_MODIFY_SCOPE, state, challenge });
  console.log('Opening your browser. Sign in as the BUDGET INBOX account and approve access.');
  console.log(`If no browser opens, visit:\n${url}\n`);
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(opener, [url], { stdio: 'ignore', detached: true })
    .on('error', () => undefined)
    .unref();
});
