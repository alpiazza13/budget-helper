/**
 * "Sync now" (`POST /sync`) hands a run off without waiting for it (ARCHITECTURE §1):
 * - locally the API runs it in its own process, in the background (`InProcessSyncTrigger`);
 * - on AWS it invokes the sync Lambda asynchronously (`LambdaSyncTrigger`). The function must have
 *   `MaximumRetryAttempts: 0` (Stage 9a) so a failed run isn't repeated; the next scheduled run picks up the work.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  describeError,
  type Logger,
  type SyncService,
  type SyncSummary,
  type SyncTrigger,
} from '@budget-helper/app-services';

/** Runs `SyncService.run()` in this process and logs how it ended; `start` resolves at once. */
export class InProcessSyncTrigger implements SyncTrigger {
  /** The run in progress, if any (tests wait on it). */
  running: Promise<void> | undefined;

  constructor(
    private readonly makeService: () => SyncService,
    private readonly logger: Logger,
  ) {}

  start(runId: string): Promise<void> {
    const run = (async () => {
      try {
        const summary = await this.makeService().run();
        this.logger.info('sync.run.finished', { runId, ...summaryFields(summary) });
      } catch (e) {
        this.logger.error('sync.run.failed', { runId, error: describeError(e) });
      }
    })();
    this.running = run;
    return Promise.resolve();
  }
}

/** The fields of a run summary worth a log line: counts and codes only. */
export function summaryFields(s: SyncSummary) {
  return {
    outcome: s.outcome,
    stored: s.stored,
    suggestionsCreated: s.suggestionsCreated,
    notStored: s.notStored,
    cursorAdvanced: s.cursorAdvanced,
    // AI health (item 7 before Stage 8): counts and a value-free code only.
    aiCalls: s.aiCalls,
    aiFailures: s.aiFailures,
    ...(s.aiFailureCode === undefined ? {} : { aiFailureCode: s.aiFailureCode }),
    ...(s.aiLimit === undefined ? {} : { aiLimit: s.aiLimit }),
  };
}

/** The event the sync Lambda receives from "Sync now" (the schedule sends none). */
export interface SyncInvokeEvent {
  runId?: string;
}

/** Asynchronous invoke (`InvocationType: Event`): Lambda queues it and answers 202 without running it here. */
export class LambdaSyncTrigger implements SyncTrigger {
  constructor(
    private readonly client: Pick<LambdaClient, 'send'>,
    private readonly functionName: string,
  ) {}

  async start(runId: string): Promise<void> {
    const event: SyncInvokeEvent = { runId };
    const out = await this.client.send(
      new InvokeCommand({
        FunctionName: this.functionName,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(JSON.stringify(event)),
      }),
    );
    if (out.StatusCode !== 202) throw new Error(`sync Lambda invoke answered ${String(out.StatusCode)}, not 202`);
  }
}

export function createLambdaSyncTrigger(region: string, functionName: string): LambdaSyncTrigger {
  return new LambdaSyncTrigger(new LambdaClient({ region }), functionName);
}
