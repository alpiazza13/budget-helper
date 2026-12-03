/**
 * `pnpm lambdas:stop|start|status` (Stage 9b): pure helpers. The CLI is `scripts/lambdas.ts`.
 *
 * Stopping sets each Lambda's reserved concurrency to 0, so AWS starts no new run of it (the schedule's and "Sync now"'s
 * invokes are dropped: no retries); starting removes the setting. A run already going when you stop it carries on to
 * its end, so `stop` then waits for the sync lease (`lock#sync`) to be free before saying it's safe to migrate.
 */

export const LAMBDA_OUTPUTS = { sync: 'SyncFunctionName', api: 'ApiFunctionName' } as const;
export type LambdaRole = keyof typeof LAMBDA_OUTPUTS;

/** The function names from `BudgetHelper-App`'s outputs; throws naming the missing output (never a value). */
export function functionNamesFrom(
  outputs: readonly { OutputKey?: string | undefined; OutputValue?: string | undefined }[],
): Record<LambdaRole, string> {
  const get = (key: string) => {
    const value = outputs.find((o) => o.OutputKey === key)?.OutputValue;
    if (!value) throw new Error(`BudgetHelper-App has no ${key} output (deployed?)`);
    return value;
  };
  return { sync: get(LAMBDA_OUTPUTS.sync), api: get(LAMBDA_OUTPUTS.api) };
}

/** What a function's reserved concurrency means here: 0 = stopped, unset = running (no other value is ever set). */
export function describeConcurrency(reserved: number | undefined): 'stopped' | 'running' | 'limited' {
  if (reserved === undefined) return 'running';
  return reserved === 0 ? 'stopped' : 'limited';
}

/**
 * Whether a sync run still holds its lease: the `lock#sync` item exists and hasn't expired. A crashed run's lease
 * expires by itself within 5 minutes (ARCHITECTURE §6.2).
 */
export function syncLeaseHeld(item: { expiresAt?: unknown } | undefined, nowMs: number): boolean {
  return item !== undefined && typeof item.expiresAt === 'number' && item.expiresAt > nowMs;
}

/** Waiting for a run in progress: a sync Lambda times out at 15 minutes, so a little more than that. */
export const SYNC_WAIT_LIMIT_MS = 16 * 60 * 1000;
export const SYNC_WAIT_POLL_MS = 10 * 1000;
