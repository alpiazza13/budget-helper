/**
 * Local API server: `pnpm dev:api [--env <file>]` (default `.env`), on 127.0.0.1:`API_PORT`. Validates the API's
 * config keys (`loadApiConfig`: what sync needs plus the login keys). "Sync now" runs sync in this process.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { serve } from '@hono/node-server';
import { ConfigError, loadApiConfig } from '@budget-helper/adapters';
import { wireApp } from './wiring.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const envPath = resolve(values.env ?? resolve(REPO_ROOT, '.env'));
if (!existsSync(envPath)) {
  console.error(`No env file at ${envPath}. Copy .env.example to .env and fill it in (docs/SETUP.md).`);
  process.exit(1);
}

let config;
try {
  // Read into a plain object; private values never go into process.env (same as the CLIs).
  config = loadApiConfig(parseEnv(readFileSync(envPath, 'utf8')));
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}

// Relative paths in the env file (service-account key, blob dir) resolve against its directory, as for the CLIs.
const { app, close } = wireApp(config, { baseDir: dirname(envPath) });

// The web app serves `/` (Vite on APP_BASE_URL, http://localhost:5173, which passes `/api` through to this server).
const port = config.API_PORT;
const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
  console.log(
    `API on http://localhost:${info.port} (NODE_ENV=${config.NODE_ENV}, tables ${config.TABLE_PREFIX}*, ` +
      `trash ${config.GMAIL_TRASH_ENABLED ? 'ENABLED' : 'disabled'}, suggester ${config.SUGGESTER})`,
  );
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(
    e.code === 'EADDRINUSE'
      ? `Port ${port} is already in use (another pnpm dev:api?). Stop it or change API_PORT.`
      : `API server error: ${e.code ?? e.name}`,
  );
  close();
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    close();
    process.exit(0);
  });
}
