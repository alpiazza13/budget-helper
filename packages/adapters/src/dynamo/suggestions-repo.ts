import { IsoDateTime, Suggestion, SuggestionStatus } from '@budget-helper/contracts';
import {
  ASK_PARTNER_SCAN_LIMIT,
  AlreadyExistsError,
  type Page,
  type PageRequest,
  type SuggestionListFilter,
  type SuggestionsRepo,
} from '@budget-helper/app-services';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { DynamoContext } from './context.js';
import { decodeCursor, encodeCursor, fromItem, isConditionFailure, pageSize, toItem, type Item } from './item.js';
import { versionedPut } from './versioned-put.js';

export const SUGGESTIONS_SCHEMA_VERSION = 1;

/** `LastEvaluatedKey` of the byStatus index: table key + index key. */
const ByStatusCursor = z.strictObject({ id: z.string().min(1), status: SuggestionStatus, createdAt: IsoDateTime });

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
    await versionedPut(this.ctx, this.table, 'Suggestion', 'id', to(stored), expectedVersion);
    return stored;
  }

  async listByStatus(
    status: SuggestionStatus,
    page: PageRequest = {},
    filter: SuggestionListFilter = {},
  ): Promise<Page<Suggestion>> {
    const limit = pageSize(page.limit);
    // A cursor from another status's listing is refused rather than passed to DynamoDB.
    let startKey = decodeCursor(
      page.cursor,
      ByStatusCursor.refine((c) => c.status === status),
    );
    const askPartner = filter.askPartner === true;
    // DynamoDB applies `Limit` before the filter, so a filtered listing repeats the query (each asking for only what's
    // still missing) until the page is full, the index ends, or ASK_PARTNER_SCAN_LIMIT items were read ("Ask
    // partner", item 4 before Stage 8: the pending list is small, so in practice the page is exact).
    const items: Suggestion[] = [];
    let scanned = 0;
    do {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: 'byStatus',
          KeyConditionExpression: '#s = :s',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': SuggestionStatus.parse(status) },
          ScanIndexForward: false,
          Limit: limit - items.length,
          ExclusiveStartKey: startKey,
          ...(askPartner && { FilterExpression: 'attribute_exists(askPartner)' }),
        }),
      );
      items.push(...(out.Items ?? []).map(from));
      scanned += out.ScannedCount ?? 0;
      startKey = out.LastEvaluatedKey;
    } while (askPartner && startKey !== undefined && items.length < limit && scanned < ASK_PARTNER_SCAN_LIMIT);
    const cursor = encodeCursor(startKey);
    return { items, ...(cursor !== undefined && { cursor }) };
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
