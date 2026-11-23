import { Interaction } from '@budget-helper/contracts';
import { AlreadyExistsError, type InteractionsRepo } from '@budget-helper/app-services';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoContext } from './context.js';
import { fromItem, isConditionFailure, toItem, type Item } from './item.js';

export const INTERACTIONS_SCHEMA_VERSION = 1;

/** Interactions are append-only audit records: never updated or deleted. */
export class DynamoInteractionsRepo implements InteractionsRepo {
  constructor(private readonly ctx: DynamoContext) {}

  private get table() {
    return this.ctx.tables.interactions;
  }

  async append(interaction: Interaction): Promise<void> {
    const item = toItem('Interactions', Interaction, INTERACTIONS_SCHEMA_VERSION, interaction, {
      sk: `${interaction.at}#${interaction.id}`,
    });
    try {
      await this.ctx.doc.send(
        new PutCommand({ TableName: this.table, Item: item, ConditionExpression: 'attribute_not_exists(sk)' }),
      );
    } catch (e) {
      if (isConditionFailure(e)) throw new AlreadyExistsError('Interaction');
      throw e;
    }
  }

  async listForSuggestion(suggestionId: string): Promise<Interaction[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.ctx.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'suggestionId = :id',
          ExpressionAttributeValues: { ':id': suggestionId },
          ScanIndexForward: true,
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items.map((i) => fromItem('Interactions', Interaction, INTERACTIONS_SCHEMA_VERSION, i, ['sk']));
  }
}
