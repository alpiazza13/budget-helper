/**
 * Sync worker handler (ARCHITECTURE §1): one `SyncService.run()` per invocation, from EventBridge Scheduler (every
 * 15 minutes, no payload) or "Sync now" (async invoke, `{ runId }`). Config is the Lambda environment plus the SSM
 * parameters under `SSM_PREFIX` `/shared` and `/sync` (ADR-0029), read once per cold start; fresh Google adapters per
 * run. Deployed with `MaximumRetryAttempts: 0` and no reserved concurrency (the account's limit is too low to reserve
 * any): `lock#sync` alone keeps runs from overlapping, and a second copy returns `locked` at once.
 *
 * A run-stopping error is logged (value-free) and rethrown so the invocation counts as failed for the alarms; it has
 * already been recorded as the cursor's `lastError`.
 */
import {
  createPersistence,
  createSyncService,
  loadLambdaEnv,
  loadSyncConfig,
  summaryFields,
  syncSucceeded,
  syncSuccessMetricLine,
  type SyncInvokeEvent,
} from '@budget-helper/adapters';
import { describeError } from '@budget-helper/app-services';
import { jsonLogger } from '../logger.js';

const config = loadSyncConfig(await loadLambdaEnv('sync', process.env));
const persistence = createPersistence(config);
const logger = jsonLogger();

export async function handler(event: SyncInvokeEvent | undefined): Promise<void> {
  // Only a ULID-shaped run ID is logged: the payload is ours, but never trust it as free text.
  const runId =
    typeof event?.runId === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(event.runId) ? event.runId : 'scheduled';
  try {
    const summary = await createSyncService({ config, baseDir: process.cwd(), repos: persistence, logger }).run();
    logger.info('sync.run.finished', { runId, ...summaryFields(summary) });
    // The staleness alarm's metric (Embedded Metric Format: CloudWatch reads it from the log line).
    if (syncSucceeded(summary)) process.stdout.write(`${syncSuccessMetricLine(new Date())}\n`);
  } catch (e) {
    logger.error('sync.run.failed', { runId, error: describeError(e) });
    throw e;
  }
}
