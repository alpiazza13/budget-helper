import { MemoryEntry } from '@budget-helper/contracts';
import type { MemoryRepo } from '@budget-helper/app-services';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, toItem } from './item.js';
import { newId } from '../ids.js';

export const MEMORY_SCHEMA_VERSION = 1;

export class DynamoMemoryRepo implements MemoryRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.memory;
  }

  /**
   * Every put adds an entry. The sort key starts with `at`, so entries sort by time; the ULID suffix keeps two rows of
   * one suggestion written in the same millisecond (a split purchase, issue #39) from overwriting each other.
   */
  async put(entry: MemoryEntry): Promise<void> {
    const item = toItem('Memory', MemoryEntry, MEMORY_SCHEMA_VERSION, entry, {
      sk: `${entry.at}#${entry.suggestionId}#${newId()}`,
    });
    await this.ctx.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async latest(key: string, limit = 5): Promise<MemoryEntry[]> {
    const out = await this.ctx.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: '#k = :k',
        ExpressionAttributeNames: { '#k': 'key' },
        ExpressionAttributeValues: { ':k': key },
        ScanIndexForward: false,
        Limit: Math.max(1, Math.min(100, Math.trunc(limit))),
      }),
    );
    return (out.Items ?? []).map((i) => fromItem('Memory', MemoryEntry, MEMORY_SCHEMA_VERSION, i, ['sk']));
  }
}
