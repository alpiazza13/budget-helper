/**
 * `pnpm sync:init --from-now | --since YYYY-MM-DD [--force] [--env <file>]`: set where sync starts.
 * - `--from-now`: the inbox's current history ID; mail already there is never suggested (cut-over, Stage 8).
 * - `--since D`: mail received since midnight of D in New York (Trash excluded), e.g. to try sync on recent mail.
 * Refuses to replace an existing cursor without `--force`. See scripts/lib/sync-cli.ts.
 */
import { parseArgs } from 'node:util';
import { createGmailAdapter } from '@budget-helper/adapters';
import { describeTarget } from './lib/data-env.js';
import { parseInitArgs, runSyncInit } from './lib/sync-cli.js';
import { loadSyncEnvOrExit, syncPersistence } from './lib/sync-wiring.js';

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    'from-now': { type: 'boolean' },
    since: { type: 'string' },
    force: { type: 'boolean' },
  },
});

const mode = parseInitArgs(values);
if (typeof mode === 'string') {
  console.error(mode);
  process.exit(1);
}

const env = loadSyncEnvOrExit(values.env);
const p = syncPersistence(env);
try {
  console.log(`(${describeTarget(env.config)})`);
  const result = await runSyncInit(mode, values.force === true, {
    meta: p.meta,
    lock: p.lock,
    mail: createGmailAdapter(env.config),
    now: () => new Date(),
  });
  for (const line of result.lines) (result.code === 0 ? console.log : console.error)(line);
  process.exitCode = result.code;
} finally {
  p.client.destroy();
}
