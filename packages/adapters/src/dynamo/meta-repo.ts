import {
  AiUsage,
  AppliedMigration,
  GroceryStoresCache,
  IsoDateTime,
  LocalDate,
  SyncCursor,
  SyncRequest,
  TabKey,
  VocabCache,
} from '@budget-helper/contracts';
import { AlreadyExistsError, type MetaRepo } from '@budget-helper/app-services';
import { GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, isConditionFailure, toItem, type Item } from './item.js';

/*
 * The Meta table holds small singleton items keyed by `pk` (ARCHITECTURE §4):
 *   sync#gmail        Gmail sync cursor
 *   vocab#<tabKey>    Category and Method lists cache (tab-lists.ts)
 *   migration#<id>    applied data migrations
 *   lock#<name>       leases (lease-lock.ts)
 *   ai-usage#<date>   AI calls made on a New York day (the daily spending limit); one small item per day
 *   sync-request      the last "Sync now" (POST /sync cooldown)
 *   grocery-stores    the "Grocery stores tracked" list cache (grocery-stores.ts, issue #43)
 * Each kind has its own schema and its own schemaVersion, so changing one kind's shape never makes the others
 * unreadable. In particular, the applied-migration record must stay readable by every future `pnpm migrate`: its
 * shape is frozen (ADR-0015), and APPLIED_MIGRATION_SCHEMA_VERSION must never change.
 */
export const SYNC_CURSOR_SCHEMA_VERSION = 1;
/*
 * 2: Category source and the Method dropdown (item 2 before Stage 8). No migration: `vocab#` is a cache, and every
 * reader treats an item it can't read (a version-1 item included) as a miss, re-reads the sheet and overwrites it
 * (`tab-lists.ts`). The exception to scripts/migrations/README.md's rule is recorded there.
 */
export const VOCAB_SCHEMA_VERSION = 2;
export const APPLIED_MIGRATION_SCHEMA_VERSION = 1;
export const AI_USAGE_SCHEMA_VERSION = 1;
export const SYNC_REQUEST_SCHEMA_VERSION = 1;
export const GROCERY_STORES_SCHEMA_VERSION = 1;

const SYNC_PK = 'sync#gmail';
const SYNC_REQUEST_PK = 'sync-request';
const GROCERY_STORES_PK = 'grocery-stores';
const AI_USAGE_PREFIX = 'ai-usage#';
const MIGRATION_PREFIX = 'migration#';

export class DynamoMetaRepo implements MetaRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.meta;
  }

  private async getItem(pk: string): Promise<Item | undefined> {
    const out = await this.ctx.doc.send(new GetCommand({ TableName: this.table, Key: { pk }, ConsistentRead: true }));
    return out.Item;
  }

  async getSyncCursor(): Promise<SyncCursor | undefined> {
    const item = await this.getItem(SYNC_PK);
    return item ? fromItem('Meta', SyncCursor, SYNC_CURSOR_SCHEMA_VERSION, item, ['pk']) : undefined;
  }

  async putSyncCursor(cursor: SyncCursor): Promise<void> {
    const item = toItem('Meta', SyncCursor, SYNC_CURSOR_SCHEMA_VERSION, cursor, { pk: SYNC_PK });
    await this.ctx.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async getVocab(tabKey: TabKey): Promise<VocabCache | undefined> {
    const item = await this.getItem(`vocab#${TabKey.parse(tabKey)}`);
    return item ? fromItem('Meta', VocabCache, VOCAB_SCHEMA_VERSION, item, ['pk']) : undefined;
  }

  async putVocab(vocab: VocabCache): Promise<void> {
    const item = toItem('Meta', VocabCache, VOCAB_SCHEMA_VERSION, vocab, { pk: `vocab#${vocab.tabKey}` });
    await this.ctx.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async getGroceryStores(): Promise<GroceryStoresCache | undefined> {
    const item = await this.getItem(GROCERY_STORES_PK);
    return item ? fromItem('Meta', GroceryStoresCache, GROCERY_STORES_SCHEMA_VERSION, item, ['pk']) : undefined;
  }

  async putGroceryStores(cache: GroceryStoresCache): Promise<void> {
    const item = toItem('Meta', GroceryStoresCache, GROCERY_STORES_SCHEMA_VERSION, cache, { pk: GROCERY_STORES_PK });
    await this.ctx.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /**
   * One conditional update: add 1 to `calls` only while it is below `max` (or the item doesn't exist yet). DynamoDB
   * applies it atomically, so two runs can't both take the last call of the day.
   */
  async takeAiCall(date: string, max: number): Promise<boolean> {
    const day = LocalDate.parse(date);
    if (!Number.isInteger(max) || max <= 0) return false;
    try {
      await this.ctx.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `${AI_USAGE_PREFIX}${day}` },
          UpdateExpression: 'SET #v = :v, #d = :d ADD #c :one',
          ConditionExpression: 'attribute_not_exists(#c) OR #c < :max',
          ExpressionAttributeNames: { '#v': 'schemaVersion', '#d': 'date', '#c': 'calls' },
          ExpressionAttributeValues: { ':v': AI_USAGE_SCHEMA_VERSION, ':d': day, ':one': 1, ':max': max },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  async getAiUsage(date: string): Promise<AiUsage | undefined> {
    const item = await this.getItem(`${AI_USAGE_PREFIX}${LocalDate.parse(date)}`);
    return item ? fromItem('Meta', AiUsage, AI_USAGE_SCHEMA_VERSION, item, ['pk']) : undefined;
  }

  /**
   * A conditional put: only if there is no request yet or the stored one is not newer than `notAfter`. Timestamps
   * are fixed-precision ISO strings, so DynamoDB's string comparison is time order.
   */
  async takeSyncRequest(request: SyncRequest, notAfter: string): Promise<boolean> {
    const item = toItem('Meta', SyncRequest, SYNC_REQUEST_SCHEMA_VERSION, request, { pk: SYNC_REQUEST_PK });
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk) OR requestedAt <= :notAfter',
          ExpressionAttributeValues: { ':notAfter': IsoDateTime.parse(notAfter) },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  async getSyncRequest(): Promise<SyncRequest | undefined> {
    const item = await this.getItem(SYNC_REQUEST_PK);
    return item ? fromItem('Meta', SyncRequest, SYNC_REQUEST_SCHEMA_VERSION, item, ['pk']) : undefined;
  }

  /** Sorted by id. Meta is a handful of items, so a filtered scan is fine. */
  async listMigrations(): Promise<AppliedMigration[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: 'begins_with(pk, :p)',
          ExpressionAttributeValues: { ':p': MIGRATION_PREFIX },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items
      .map((i) => fromItem('Meta', AppliedMigration, APPLIED_MIGRATION_SCHEMA_VERSION, i, ['pk']))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async recordMigration(migration: AppliedMigration): Promise<void> {
    const item = toItem('Meta', AppliedMigration, APPLIED_MIGRATION_SCHEMA_VERSION, migration, {
      pk: `${MIGRATION_PREFIX}${migration.id}`,
    });
    try {
      await this.ctx.doc.send(
        new PutCommand({ TableName: this.table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new AlreadyExistsError('Migration');
      throw e;
    }
  }
}
