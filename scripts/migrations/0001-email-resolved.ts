/**
 * SourceEmails schema version 1 → 2 (item 6 before Stage 8, ADR-0023): `trashedAt` becomes
 * `resolved: { at, action: 'trash' }`, so one field says whether an email was resolved in Gmail and how (`label` or
 * `trash`). Emails without `trashedAt` only get the new version.
 *
 * Idempotent: items that aren't schema version 1 are skipped, so a re-run changes nothing. Each rewrite is conditional
 * on the item still being schema version 1 AND still at the optimistic-concurrency `version` it was scanned at, so a
 * write by other code meanwhile (old code still writes version-1 items: dismiss, trash, sync linking) is never
 * overwritten with the stale scanned copy: the put fails, the migration stops, and a re-run scans fresh data.
 * Stop sync, the schedule and `pnpm dev:api` while migrating (RUNBOOK). Logs counts only.
 */
import { PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from '@budget-helper/adapters';
import type { Migration, MigrationContext } from '../lib/migrations.js';

type Item = Record<string, unknown>;

/** The version-2 item for a version-1 one (pure; exported for the test). */
export function upgradeEmailItem(item: Item): Item {
  const { trashedAt, ...rest } = item;
  return {
    ...rest,
    ...(typeof trashedAt === 'string' ? { resolved: { at: trashedAt, action: 'trash' } } : {}),
    schemaVersion: 2,
  };
}

/** The migration itself; `pageSize` (the Scan's `Limit`) is only set by the test, to exercise paging. */
export async function upgradeEmails(
  { ctx, log, renewLock }: Pick<MigrationContext, 'log' | 'renewLock'> & { ctx: DynamoContext },
  pageSize?: number,
): Promise<void> {
  const table = ctx.tables.emails;
  let start: Item | undefined;
  let scanned = 0;
  let upgraded = 0;
  let withTrash = 0;
  let alreadyV2 = 0;
  let other = 0;
  do {
    const out = await ctx.doc.send(
      new ScanCommand({ TableName: table, ExclusiveStartKey: start, ...(pageSize ? { Limit: pageSize } : {}) }),
    );
    for (const item of out.Items ?? []) {
      scanned++;
      if (item.schemaVersion === 2) alreadyV2++;
      if (item.schemaVersion !== 1) {
        if (item.schemaVersion !== 2) other++;
        continue;
      }
      const version: unknown = item.version;
      // Every stored email has one (the schema requires it); refuse rather than write without the version check.
      if (typeof version !== 'number') throw new Error(`SourceEmails item ${scanned} has no numeric version`);
      if (typeof item.trashedAt === 'string') withTrash++;
      await ctx.doc.send(
        new PutCommand({
          TableName: table,
          Item: upgradeEmailItem(item),
          ConditionExpression: '#sv = :one AND #ver = :ver',
          ExpressionAttributeNames: { '#sv': 'schemaVersion', '#ver': 'version' },
          ExpressionAttributeValues: { ':one': 1, ':ver': version },
        }),
      );
      upgraded++;
    }
    start = out.LastEvaluatedKey;
    if (start) await renewLock();
  } while (start);
  log(
    `SourceEmails: scanned ${scanned}, upgraded ${upgraded} (${withTrash} trashed), already v2 ${alreadyV2}` +
      (other > 0 ? `, other versions left alone ${other}` : ''),
  );
}

export default {
  description: "SourceEmails v1 → v2: trashedAt becomes resolved { at, action: 'trash' }",
  up: (context) => upgradeEmails(context),
} satisfies Migration;
