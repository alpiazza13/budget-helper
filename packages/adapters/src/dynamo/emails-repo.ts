import { EmailDisposition, SourceEmail } from '@budget-helper/contracts';
import {
  AlreadyExistsError,
  VersionConflictError,
  type EmailsRepo,
  type Page,
  type PageRequest,
} from '@budget-helper/app-services';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { decodeCursor, encodeCursor, fromItem, isConditionFailure, pageSize, toItem } from './item.js';

export const EMAILS_SCHEMA_VERSION = 1;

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

  async update(email: SourceEmail): Promise<void> {
    try {
      await this.ctx.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: to(email),
          ConditionExpression: 'attribute_exists(messageId)',
        }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new VersionConflictError('SourceEmail');
      throw e;
    }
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
        ExclusiveStartKey: decodeCursor(page.cursor),
      }),
    );
    const cursor = encodeCursor(out.LastEvaluatedKey);
    return { items: (out.Items ?? []).map(from), ...(cursor !== undefined && { cursor }) };
  }
}
