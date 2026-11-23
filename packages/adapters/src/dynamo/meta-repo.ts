import { AppliedMigration, SyncCursor, TabKey, VocabCache } from '@budget-helper/contracts';
import { AlreadyExistsError, type MetaRepo } from '@budget-helper/app-services';
import { GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, isConditionFailure, toItem, type Item } from './item.js';

/*
 * The Meta table holds small singleton items keyed by `pk` (ARCHITECTURE §4):
 *   sync#gmail        Gmail sync cursor
 *   vocab#<tabKey>    category vocabulary cache
 *   migration#<id>    applied data migrations
 *   lock#<name>       leases (lease-lock.ts)
 * Each kind has its own schema and its own schemaVersion, so changing one kind's shape never makes the others
 * unreadable. In particular, the applied-migration record must stay readable by every future `pnpm migrate`: its
 * shape is frozen (ADR-0015), and APPLIED_MIGRATION_SCHEMA_VERSION must never change.
 */
export const SYNC_CURSOR_SCHEMA_VERSION = 1;
export const VOCAB_SCHEMA_VERSION = 1;
export const APPLIED_MIGRATION_SCHEMA_VERSION = 1;

const SYNC_PK = 'sync#gmail';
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
