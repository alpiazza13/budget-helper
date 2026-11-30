import { EmailDisposition, isWaitingDisposition, SourceEmail } from '@budget-helper/contracts';
import {
  AlreadyExistsError,
  type EmailListFilter,
  type EmailsRepo,
  type Page,
  type PageRequest,
} from '@budget-helper/app-services';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { DynamoContext } from './context.js';
import { decodeCursor, encodeCursor, fromItem, isConditionFailure, pageSize, toItem } from './item.js';
import { versionedPut } from './versioned-put.js';

/** 2: `trashedAt` became `resolved: { at, action }` (migration 0001, item 6 before Stage 8). */
export const EMAILS_SCHEMA_VERSION = 2;

/** Most queries one filtered listing makes (each reads at most a page of the index). */
const FILTERED_QUERIES = 5;

/** `LastEvaluatedKey` of the byDisposition index: table key + index key. */
const ByDispositionCursor = z.strictObject({
  messageId: z.string().min(1),
  disposition: EmailDisposition,
  internalDate: z.number().int(),
});

/** `LastEvaluatedKey` of the byWaiting index. */
const ByWaitingCursor = z.strictObject({
  messageId: z.string().min(1),
  waiting: EmailDisposition,
  internalDate: z.number().int(),
});

/**
 * The `byWaiting` key (ADR-0024): the disposition while the email waits in Needs attention (`unparsed`, `ignored`,
 * `unreadable`, not dismissed), absent otherwise. Storage-only and derived here on every write, `create` and the full
 * versioned put of `update` alike, so no caller can leave the index wrong; `from` strips it again.
 */
export function waitingKey(email: SourceEmail): { waiting?: string } {
  return isWaitingDisposition(email.disposition) && email.dismissedAt === undefined
    ? { waiting: email.disposition }
    : {};
}

const from = (item: Record<string, unknown>) =>
  fromItem('SourceEmails', SourceEmail, EMAILS_SCHEMA_VERSION, item, ['waiting']);
const to = (email: SourceEmail) => toItem('SourceEmails', SourceEmail, EMAILS_SCHEMA_VERSION, email, waitingKey(email));

export class DynamoEmailsRepo implements EmailsRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.emails;
  }

  async get(messageId: string): Promise<SourceEmail | undefined> {
    const out = await this.ctx.doc.send(
      new GetCommand({ TableName: this.table, Key: { messageId }, ConsistentRead: true }),
    );
    return out.Item ? from(out.Item) : undefined;
  }

  async exists(messageId: string): Promise<boolean> {
    const out = await this.ctx.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: { messageId },
        ProjectionExpression: 'messageId',
        ConsistentRead: true,
      }),
    );
    return out.Item !== undefined;
  }

  async create(email: SourceEmail): Promise<void> {
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: to(email),
          ConditionExpression: 'attribute_not_exists(messageId)',
        }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new AlreadyExistsError('SourceEmail');
      throw e;
    }
  }

  async update(next: SourceEmail, expectedVersion: number): Promise<SourceEmail> {
    const stored: SourceEmail = { ...next, version: expectedVersion + 1 };
    await versionedPut(this.ctx, this.table, 'SourceEmail', 'messageId', to(stored), expectedVersion);
    return stored;
  }

  async listByDisposition(
    disposition: EmailDisposition,
    page: PageRequest = {},
    filter: EmailListFilter = {},
  ): Promise<Page<SourceEmail>> {
    if (filter.dismissed === false && isWaitingDisposition(disposition)) return this.listWaiting(disposition, page);
    const limit = pageSize(page.limit);
    // A cursor from another disposition's listing is refused rather than passed to DynamoDB.
    let startKey = decodeCursor(
      page.cursor,
      ByDispositionCursor.refine((c) => c.disposition === disposition),
    );
    const dismissedFilter =
      filter.dismissed === undefined
        ? {}
        : {
            FilterExpression: filter.dismissed ? 'attribute_exists(dismissedAt)' : 'attribute_not_exists(dismissedAt)',
          };
    // DynamoDB applies `Limit` before the filter, so a filtered query is repeated (at most FILTERED_QUERIES times,
    // each asking for only what's still missing) until the page is full or the index ends. Bounded reads per request.
    const items: SourceEmail[] = [];
    for (let i = 0; i < (filter.dismissed === undefined ? 1 : FILTERED_QUERIES); i++) {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: 'byDisposition',
          KeyConditionExpression: 'disposition = :d',
          ExpressionAttributeValues: { ':d': EmailDisposition.parse(disposition) },
          ScanIndexForward: false,
          Limit: limit - items.length,
          ExclusiveStartKey: startKey,
          ...dismissedFilter,
        }),
      );
      items.push(...(out.Items ?? []).map(from));
      startKey = out.LastEvaluatedKey;
      if (startKey === undefined || items.length >= limit) break;
    }
    const cursor = encodeCursor(startKey);
    return { items, ...(cursor !== undefined && { cursor }) };
  }

  /**
   * The emails of `disposition` still waiting in Needs attention, newest first, from the sparse byWaiting index: one
   * query per page, exact however many emails were dismissed (item 3 before Stage 8). A page is short only at the end.
   */
  private async listWaiting(disposition: EmailDisposition, page: PageRequest): Promise<Page<SourceEmail>> {
    const startKey = decodeCursor(
      page.cursor,
      ByWaitingCursor.refine((c) => c.waiting === disposition),
    );
    const out = await this.ctx.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'byWaiting',
        KeyConditionExpression: 'waiting = :w',
        ExpressionAttributeValues: { ':w': disposition },
        ScanIndexForward: false,
        Limit: pageSize(page.limit),
        ExclusiveStartKey: startKey,
      }),
    );
    const cursor = encodeCursor(out.LastEvaluatedKey);
    return { items: (out.Items ?? []).map(from), ...(cursor !== undefined && { cursor }) };
  }
}
