/**
 * `pnpm sync [--env <file>] [--verbose]`: one sync run (ARCHITECTURE §6.2), then a summary.
 * `pnpm sync:watch` (= `--watch`): a run every 15 minutes in the foreground, until Ctrl-C; a failed run is reported
 * and the next one still happens.
 *
 * Needs a starting cursor first: `pnpm sync:init --from-now` or `--since YYYY-MM-DD`. `SUGGESTER=fake` works offline;
 * `SUGGESTER=bedrock` calls Claude on Bedrock with `AWS_PROFILE` (`--verbose` also prints token counts per call).
 * Nothing is trashed while `GMAIL_TRASH_ENABLED=false` (it prints `sync.would_trash messageId=…`).
 */
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { describeTarget } from './lib/data-env.js';
import { explainSyncError, formatSummary } from './lib/sync-cli.js';
import { consoleLogger, createSyncService, loadSyncEnvOrExit, syncPersistence } from './lib/sync-wiring.js';

const WATCH_INTERVAL_MS = 15 * 60_000;

const { values } = parseArgs({
  options: { env: { type: 'string' }, watch: { type: 'boolean' }, verbose: { type: 'boolean' } },
});

const env = loadSyncEnvOrExit(values.env);
const p = syncPersistence(env);
const logger = consoleLogger(values.verbose === true);
console.log(
  `(${describeTarget(env.config)}; trash ${env.config.GMAIL_TRASH_ENABLED ? 'ENABLED' : 'disabled'}; ` +
    `suggester ${env.config.SUGGESTER})`,
);

/** One run; returns whether it completed without a run-stopping error. */
async function once(): Promise<boolean> {
  const started = new Date();
  try {
    const summary = await createSyncService(env, p, logger).run();
    console.log(`[${started.toISOString()}] sync`);
    for (const line of formatSummary(summary)) console.log(line);
    return summary.outcome !== 'not_initialized';
  } catch (e) {
    console.error(`[${started.toISOString()}] ${explainSyncError(e)}`);
    return false;
  }
}

try {
  if (values.watch !== true) {
    process.exitCode = (await once()) ? 0 : 1;
  } else {
    const stop = new AbortController();
    process.once('SIGINT', () => {
      stop.abort();
    });
    console.log('Syncing every 15 minutes. Ctrl-C to stop.');
    while (!stop.signal.aborted) {
      await once();
      await sleep(WATCH_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  }
} finally {
  p.client.destroy();
}
