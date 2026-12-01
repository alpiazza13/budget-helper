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
    const query = (Limit: number, ExclusiveStartKey: Item | undefined, FilterExpression?: string) =>
      this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: 'byStatus',
          KeyConditionExpression: '#s = :s',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': SuggestionStatus.parse(status) },
          ScanIndexForward: false,
          Limit,
          ExclusiveStartKey,
          ...(FilterExpression === undefined ? {} : { FilterExpression }),
        }),
      );
    if (filter.askPartner !== true) {
      const out = await query(limit, startKey);
      const cursor = encodeCursor(out.LastEvaluatedKey);
      return { items: (out.Items ?? []).map(from), ...(cursor !== undefined && { cursor }) };
    }
    // "Ask partner" (item 4 before Stage 8). DynamoDB applies `Limit` before the filter, so each query reads up to
    // what's left of ASK_PARTNER_SCAN_LIMIT and the first `limit` matches are kept; the cursor is then the last kept
    // item's index key, so no match is skipped. Usually one query; more only past DynamoDB's 1 MB page.
    const items: Suggestion[] = [];
    let scanned = 0;
    while (items.length < limit && scanned < ASK_PARTNER_SCAN_LIMIT) {
      const out = await query(ASK_PARTNER_SCAN_LIMIT - scanned, startKey, 'attribute_exists(askPartner)');
      scanned += out.ScannedCount ?? 0;
      const matches = (out.Items ?? []).map(from);
      const room = limit - items.length;
      items.push(...matches.slice(0, room));
      if (matches.length > room) {
        const last = items[items.length - 1];
        startKey = last && { id: last.id, status: last.status, createdAt: last.createdAt };
        break;
      }
      startKey = out.LastEvaluatedKey;
      if (startKey === undefined) break;
    }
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
