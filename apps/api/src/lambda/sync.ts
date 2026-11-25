/**
 * Sync worker handler (ARCHITECTURE §1): one `SyncService.run()` per invocation, from EventBridge Scheduler (every
 * 15 minutes, no payload) or "Sync now" (async invoke, `{ runId }`). Config from the Lambda environment (SSM in
 * Stage 9); built once per cold start, with fresh Google adapters per run. Stage 9a deploys it with reserved
 * concurrency 1 and `MaximumRetryAttempts: 0`.
 *
 * A run-stopping error is logged (value-free) and rethrown so the invocation counts as failed for the alarms; it has
 * already been recorded as the cursor's `lastError`.
 */
import {
  createPersistence,
  createSyncService,
  loadSyncConfig,
  summaryFields,
  type SyncInvokeEvent,
} from '@budget-helper/adapters';
import { describeError } from '@budget-helper/app-services';
import { jsonLogger } from '../logger.js';

const config = loadSyncConfig(process.env);
const persistence = createPersistence(config);
const logger = jsonLogger();

export async function handler(event: SyncInvokeEvent | undefined): Promise<void> {
  // Only a ULID-shaped run ID is logged: the payload is ours, but never trust it as free text.
  const runId =
    typeof event?.runId === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(event.runId) ? event.runId : 'scheduled';
  try {
    const summary = await createSyncService({ config, baseDir: process.cwd(), repos: persistence, logger }).run();
    logger.info('sync.run.finished', { runId, ...summaryFields(summary) });
  } catch (e) {
    logger.error('sync.run.failed', { runId, error: describeError(e) });
    throw e;
  }
}
