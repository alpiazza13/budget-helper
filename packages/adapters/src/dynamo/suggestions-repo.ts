import { Suggestion, SuggestionStatus } from '@budget-helper/contracts';
import {
  AlreadyExistsError,
  VersionConflictError,
  type Page,
  type PageRequest,
  type SuggestionsRepo,
} from '@budget-helper/app-services';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { decodeCursor, encodeCursor, fromItem, isConditionFailure, pageSize, toItem, type Item } from './item.js';

export const SUGGESTIONS_SCHEMA_VERSION = 1;

const from = (item: Item) => fromItem('Suggestions', Suggestion, SUGGESTIONS_SCHEMA_VERSION, item);
const to = (s: Suggestion) => toItem('Suggestions', Suggestion, SUGGESTIONS_SCHEMA_VERSION, s);

export class DynamoSuggestionsRepo implements SuggestionsRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.suggestions;
  }

  async get(id: string): Promise<Suggestion | undefined> {
    const out = await this.ctx.doc.send(new GetCommand({ TableName: this.table, Key: { id }, ConsistentRead: true }));
    return out.Item ? from(out.Item) : undefined;
  }

  async create(suggestion: Suggestion): Promise<void> {
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: to(suggestion),
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new AlreadyExistsError('Suggestion');
      throw e;
    }
  }

  async update(next: Suggestion, expectedVersion: number): Promise<Suggestion> {
    const stored: Suggestion = { ...next, version: expectedVersion + 1 };
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: to(stored),
          // attribute_exists: an update never creates a suggestion that was never stored.
          ConditionExpression: 'attribute_exists(id) AND #v = :expected',
          ExpressionAttributeNames: { '#v': 'version' },
          ExpressionAttributeValues: { ':expected': expectedVersion },
        }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new VersionConflictError('Suggestion');
      throw e;
    }
    return stored;
  }

  async listByStatus(status: SuggestionStatus, page: PageRequest = {}): Promise<Page<Suggestion>> {
    const out = await this.ctx.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'byStatus',
        KeyConditionExpression: '#s = :s',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':s': SuggestionStatus.parse(status) },
        ScanIndexForward: false,
        Limit: pageSize(page.limit),
        ExclusiveStartKey: decodeCursor(page.cursor),
      }),
    );
    const cursor = encodeCursor(out.LastEvaluatedKey);
    return { items: (out.Items ?? []).map(from), ...(cursor !== undefined && { cursor }) };
  }

  async findByDedupeKey(dedupeKey: string): Promise<Suggestion[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: 'byDedupeKey',
          KeyConditionExpression: 'dedupeKey = :k',
          ExpressionAttributeValues: { ':k': dedupeKey },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items.map(from);
  }
}
