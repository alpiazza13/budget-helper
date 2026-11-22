import { NotFoundError, VersionConflictError } from '@budget-helper/app-services';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { isConditionFailure, type Item } from './item.js';

/**
 * Optimistic-concurrency write: replace the item keyed by `keyAttr` only if its stored `version` equals
 * `expectedVersion`. On failure, DynamoDB returns the stored item (if any), which tells "changed since you read it"
 * (VersionConflictError) apart from "never stored" (NotFoundError), without a second read.
 */
export async function versionedPut(
  ctx: DynamoContext,
  table: string,
  entity: string,
  keyAttr: string,
  item: Item,
  expectedVersion: number,
): Promise<void> {
  try {
    await ctx.doc.send(
      new PutCommand({
        TableName: table,
        Item: item,
        ConditionExpression: 'attribute_exists(#k) AND #v = :expected',
        ExpressionAttributeNames: { '#k': keyAttr, '#v': 'version' },
        ExpressionAttributeValues: { ':expected': expectedVersion },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
  } catch (e) {
    if (!isConditionFailure(e)) throw e;
    const stored = (e as { Item?: unknown }).Item;
    throw stored === undefined ? new NotFoundError(entity) : new VersionConflictError(entity);
  }
}
