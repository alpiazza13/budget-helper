import { EmailDisposition, SourceEmail } from '@budget-helper/contracts';
import { AlreadyExistsError, type EmailsRepo, type Page, type PageRequest } from '@budget-helper/app-services';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { DynamoContext } from './context.js';
import { decodeCursor, encodeCursor, fromItem, isConditionFailure, pageSize, toItem } from './item.js';
import { versionedPut } from './versioned-put.js';

export const EMAILS_SCHEMA_VERSION = 1;

/** `LastEvaluatedKey` of the byDisposition index: table key + index key. */
const ByDispositionCursor = z.strictObject({
  messageId: z.string().min(1),
  disposition: EmailDisposition,
  internalDate: z.number().int(),
});

const from = (item: Record<string, unknown>) => fromItem('SourceEmails', SourceEmail, EMAILS_SCHEMA_VERSION, item);
const to = (email: SourceEmail) => toItem('SourceEmails', SourceEmail, EMAILS_SCHEMA_VERSION, email);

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

  async listByDisposition(disposition: EmailDisposition, page: PageRequest = {}): Promise<Page<SourceEmail>> {
    const out = await this.ctx.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'byDisposition',
        KeyConditionExpression: 'disposition = :d',
        ExpressionAttributeValues: { ':d': EmailDisposition.parse(disposition) },
        ScanIndexForward: false,
        Limit: pageSize(page.limit),
        // A cursor from another disposition's listing is refused rather than passed to DynamoDB.
        ExclusiveStartKey: decodeCursor(
          page.cursor,
          ByDispositionCursor.refine((c) => c.disposition === disposition),
        ),
      }),
    );
    const cursor = encodeCursor(out.LastEvaluatedKey);
    return { items: (out.Items ?? []).map(from), ...(cursor !== undefined && { cursor }) };
  }
}
