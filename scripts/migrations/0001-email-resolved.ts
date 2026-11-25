/**
 * SourceEmails schema version 1 → 2 (item 6 before Stage 8, ADR-0023): `trashedAt` becomes
 * `resolved: { at, action: 'trash' }`, so one field says whether an email was resolved in Gmail and how (`label` or
 * `trash`). Emails without `trashedAt` only get the new version.
 *
 * Idempotent: items that aren't version 1 are skipped, so a re-run changes nothing. Each rewrite is conditional on
 * the item still being version 1, so an item another writer changed meanwhile is never overwritten (the put fails and
 * the migration stops; re-run it). Logs counts only.
 */
import { PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { Migration } from '../lib/migrations.js';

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

export default {
  description: "SourceEmails v1 → v2: trashedAt becomes resolved { at, action: 'trash' }",
  async up({ ctx, log, renewLock }) {
    const table = ctx.tables.emails;
    let start: Item | undefined;
    let scanned = 0;
    let upgraded = 0;
    let withTrash = 0;
    let skipped = 0;
    do {
      const out = await ctx.doc.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start }));
      for (const item of out.Items ?? []) {
        scanned++;
        if (item.schemaVersion !== 1) {
          skipped++;
          continue;
        }
        if (typeof item.trashedAt === 'string') withTrash++;
        await ctx.doc.send(
          new PutCommand({
            TableName: table,
            Item: upgradeEmailItem(item),
            ConditionExpression: '#v = :one',
            ExpressionAttributeNames: { '#v': 'schemaVersion' },
            ExpressionAttributeValues: { ':one': 1 },
          }),
        );
        upgraded++;
      }
      start = out.LastEvaluatedKey;
      if (start) await renewLock();
    } while (start);
    log(`SourceEmails: scanned ${scanned}, upgraded ${upgraded} (${withTrash} trashed), already v2 ${skipped}`);
  },
} satisfies Migration;
