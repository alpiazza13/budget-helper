import { IsoDateTime, User, UserEmail } from '@budget-helper/contracts';
import type { UsersRepo } from '@budget-helper/app-services';
import { DeleteCommand, GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, isConditionFailure, toItem, type Item } from './item.js';

export const USERS_SCHEMA_VERSION = 1;

export class DynamoUsersRepo implements UsersRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.users;
  }

  async get(email: string): Promise<User | undefined> {
    const key = UserEmail.parse(email);
    // Consistent: the per-request allowlist check must see a removal immediately (DESIGN §13).
    const out = await this.ctx.doc.send(
      new GetCommand({ TableName: this.table, Key: { email: key }, ConsistentRead: true }),
    );
    return out.Item ? fromItem('Users', User, USERS_SCHEMA_VERSION, out.Item) : undefined;
  }

  async put(user: User): Promise<void> {
    const item = toItem('Users', User, USERS_SCHEMA_VERSION, user);
    await this.ctx.doc.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async recordLogin(email: string, at: string): Promise<boolean> {
    const key = UserEmail.parse(email);
    try {
      // Conditional, unlike `put`: a user removed since the allowlist check must not be re-created by signing in.
      await this.ctx.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { email: key },
          UpdateExpression: 'SET lastLoginAt = :at',
          ConditionExpression: 'attribute_exists(email) AND schemaVersion = :v',
          ExpressionAttributeValues: { ':at': IsoDateTime.parse(at), ':v': USERS_SCHEMA_VERSION },
        }),
      );
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  async remove(email: string): Promise<boolean> {
    const out = await this.ctx.doc.send(
      new DeleteCommand({ TableName: this.table, Key: { email: UserEmail.parse(email) }, ReturnValues: 'ALL_OLD' }),
    );
    return out.Attributes !== undefined;
  }

  /** The allowlist is a handful of people, so a scan is fine. Sorted by email. */
  async list(): Promise<User[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(new ScanCommand({ TableName: this.table, ExclusiveStartKey: start }));
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items
      .map((i) => fromItem('Users', User, USERS_SCHEMA_VERSION, i))
      .sort((a, b) => a.email.localeCompare(b.email));
  }
}
