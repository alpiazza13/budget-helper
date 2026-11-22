import { ParsingRules } from '@budget-helper/contracts';
import { VersionConflictError, type RulesRepo } from '@budget-helper/app-services';
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, isConditionFailure, toItem, type Item } from './item.js';

export const RULES_SCHEMA_VERSION = 1;
const RULESET = 'default';

/** Zero-padded so string order is version order. */
export const versionSk = (version: number) => String(version).padStart(6, '0');

const from = (item: Item) => fromItem('ParsingRules', ParsingRules, RULES_SCHEMA_VERSION, item, ['sk']);

/**
 * Parsing-rules versions (F11). Versions are immutable except for the `active` flag; exactly one is active once any
 * exist. Rules text is the owner's and is never logged.
 */
export class DynamoRulesRepo implements RulesRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.rules;
  }

  async list(): Promise<ParsingRules[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'ruleset = :r',
          ExpressionAttributeValues: { ':r': RULESET },
          ScanIndexForward: false,
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items.map(from);
  }

  /** Newest first, a few at a time, stopping at the first active version (normally the newest). */
  async getActive(): Promise<ParsingRules | undefined> {
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'ruleset = :r',
          ExpressionAttributeValues: { ':r': RULESET },
          ScanIndexForward: false,
          ConsistentRead: true,
          Limit: 5,
          ExclusiveStartKey: start,
        }),
      );
      const active = (out.Items ?? []).map(from).find((r) => r.active);
      if (active) return active;
      start = out.LastEvaluatedKey;
    } while (start);
    return undefined;
  }

  async getVersion(version: number): Promise<ParsingRules | undefined> {
    const out = await this.ctx.doc.send(
      new GetCommand({
        TableName: this.table,
        Key: { ruleset: RULESET, sk: versionSk(version) },
        ConsistentRead: true,
      }),
    );
    return out.Item ? from(out.Item) : undefined;
  }

  async createVersion(input: { text: string; createdBy: string; createdAt: string }): Promise<ParsingRules> {
    const latestOut = await this.ctx.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: 'ruleset = :r',
        ExpressionAttributeValues: { ':r': RULESET },
        ScanIndexForward: false,
        Limit: 1,
        ConsistentRead: true,
      }),
    );
    const latestItem = latestOut.Items?.[0];
    const latest = latestItem ? from(latestItem) : undefined;
    const active = await this.getActive();

    const next: ParsingRules = {
      ruleset: RULESET,
      version: (latest?.version ?? 0) + 1,
      text: input.text,
      createdBy: input.createdBy,
      createdAt: input.createdAt,
      active: true,
    };
    const item = toItem('ParsingRules', ParsingRules, RULES_SCHEMA_VERSION, next, { sk: versionSk(next.version) });

    try {
      await this.ctx.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            // Two writers that read the same latest version both target the same key: one of them fails here.
            { Put: { TableName: this.table, Item: item, ConditionExpression: 'attribute_not_exists(sk)' } },
            ...(active
              ? [
                  {
                    Update: {
                      TableName: this.table,
                      Key: { ruleset: RULESET, sk: versionSk(active.version) },
                      UpdateExpression: 'SET active = :f',
                      ConditionExpression: 'active = :t',
                      ExpressionAttributeValues: { ':f': false, ':t': true },
                    },
                  },
                ]
              : []),
          ],
        }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new VersionConflictError('ParsingRules');
      throw e;
    }
    return next;
  }
}
