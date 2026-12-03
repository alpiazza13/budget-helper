/**
 * `pnpm lambdas:stop|start|status` (Stage 9b): pure helpers. The CLI is `scripts/lambdas.ts`.
 *
 * Stopping sets each Lambda's reserved concurrency to 0, so AWS starts no new run of it (the schedule's and "Sync now"'s
 * invokes are dropped, or held in AWS's async queue, up to the max event age, and run after `start`); starting removes
 * the setting. A run already going when you stop it carries on to
 * its end, so `stop` then waits: a fixed grace for an API request in flight (approve writes data inside the request,
 * up to 29 s) and a sync still starting up before it takes its lease, then until the sync lease (`lock#sync`) is free,
 * before saying it's safe to migrate (review).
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

/** After stopping, before reading the lease: longer than the API's 29 s timeout plus a sync's start-up. */
export const STOP_GRACE_MS = 45 * 1000;
/**
 * Waiting for a run in progress: a sync Lambda times out at 15 minutes, and a run killed by the timeout leaves its
 * 5-minute lease to expire on its own, so 15 + 5 + 1. Past it, `stop` exits 1 (so `&& pnpm migrate` doesn't run).
 */
export const SYNC_WAIT_LIMIT_MS = 21 * 60 * 1000;
export const SYNC_WAIT_POLL_MS = 10 * 1000;
