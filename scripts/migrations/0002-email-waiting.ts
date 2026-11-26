/**
 * Backfill the sparse `byWaiting` index (item 3 before Stage 8, ADR-0024): every stored `unparsed` / `ignored` email
 * that isn't dismissed and has no `waiting` attribute yet is re-put through `EmailsRepo.update(email, email.version)`,
 * whose `to()` derives `waiting`. Needs the repo code that derives and strips `waiting` (same change). The index
 * itself comes from `pnpm db:create-tables` (either order works: DynamoDB fills a new GSI from stored items).
 *
 * No schema-version bump: the stored shape of `SourceEmail` doesn't change, `waiting` is storage-only (ADR-0024 records
 * this exception to scripts/migrations/README.md).
 *
 * Every write is versioned. On a `VersionConflictError` the email is re-read: if it is now dismissed (a Dismiss racing
 * the backfill) it is skipped, never brought back; otherwise the update is retried with the fresh version (whose own
 * put derives `waiting` anyway). Idempotent: items that already carry `waiting`, or don't need it, are skipped.
 * Stop sync, the schedule and `pnpm dev:api` while migrating (README). Logs counts only.
 */
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { VersionConflictError } from '@budget-helper/app-services';
import { isWaitingDisposition } from '@budget-helper/contracts';
import type { DynamoContext, Repos } from '@budget-helper/adapters';
import type { Migration, MigrationContext } from '../lib/migrations.js';

type Item = Record<string, unknown>;

/** Attempts per email before giving up on a run of conflicts (each re-reads first). */
const MAX_ATTEMPTS = 3;

/** True for a stored item that should be in byWaiting but isn't (pure; exported for the test). */
export function needsWaiting(item: Item): boolean {
  const d = item.disposition;
  return (d === 'unparsed' || d === 'ignored') && item.dismissedAt === undefined && item.waiting === undefined;
}

type Outcome = 'backfilled' | 'skipped_dismissed' | 'skipped_changed' | 'skipped_gone';

async function backfillOne(repos: Pick<Repos, 'emails'>, messageId: string): Promise<Outcome> {
  for (let attempt = 1; ; attempt++) {
    const email = await repos.emails.get(messageId);
    if (!email) return 'skipped_gone';
    if (email.dismissedAt !== undefined) return 'skipped_dismissed';
    // Changed meanwhile (e.g. sync linked it and it is `suggested` now): nothing to backfill.
    if (!isWaitingDisposition(email.disposition)) return 'skipped_changed';
    try {
      await repos.emails.update(email, email.version);
      return 'backfilled';
    } catch (e) {
      if (!(e instanceof VersionConflictError) || attempt >= MAX_ATTEMPTS) throw e;
    }
  }
}

/** The migration itself; `pageSize` (the Scan's `Limit`) is only set by the test, to exercise paging. */
export async function backfillWaiting(
  {
    ctx,
    repos,
    log,
    renewLock,
  }: Pick<MigrationContext, 'log' | 'renewLock'> & { ctx: DynamoContext; repos: Pick<Repos, 'emails'> },
  pageSize?: number,
): Promise<void> {
  let start: Item | undefined;
  let scanned = 0;
  const counts: Record<Outcome, number> = {
    backfilled: 0,
    skipped_dismissed: 0,
    skipped_changed: 0,
    skipped_gone: 0,
  };
  do {
    const out = await ctx.doc.send(
      new ScanCommand({
        TableName: ctx.tables.emails,
        ExclusiveStartKey: start,
        ProjectionExpression: 'messageId, disposition, dismissedAt, waiting',
        ...(pageSize ? { Limit: pageSize } : {}),
      }),
    );
    for (const item of out.Items ?? []) {
      scanned++;
      if (!needsWaiting(item)) continue;
      counts[await backfillOne(repos, String(item.messageId))]++;
    }
    start = out.LastEvaluatedKey;
    if (start) await renewLock();
  } while (start);
  log(
    `SourceEmails: scanned ${scanned}, backfilled ${counts.backfilled}, ` +
      `skipped (dismissed meanwhile) ${counts.skipped_dismissed}, skipped (changed meanwhile) ` +
      `${counts.skipped_changed}, skipped (gone) ${counts.skipped_gone}`,
  );
}

export default {
  description: 'SourceEmails: backfill waiting (byWaiting index) on unparsed/ignored emails not dismissed',
  up: (context) => backfillWaiting(context),
} satisfies Migration;
