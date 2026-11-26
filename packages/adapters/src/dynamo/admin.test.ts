import { CreateTableCommand, DescribeTableCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDocClient, createDynamoClient } from '../aws.js';
import { newId } from '../ids.js';
import { createTables, deleteTables } from './admin.js';
import { TABLES, toCreateTableInput } from './tables.js';
import { localDynamoAvailable, testDynamoEndpoint } from './testing.js';

const available = await localDynamoAvailable();

describe.skipIf(!available)('createTables on existing tables (DynamoDB Local)', () => {
  let client: DynamoDBClient;
  const prefix = `bhtest-${newId().toLowerCase()}-`;
  const emailsTable = `${prefix}${TABLES.emails.name}`;

  beforeAll(async () => {
    client = createDynamoClient({ region: 'us-east-1', endpoint: testDynamoEndpoint() });
    // SourceEmails as it was before item 3: byDisposition only.
    const old = { ...TABLES.emails, indexes: TABLES.emails.indexes.filter((i) => i.name === 'byDisposition') };
    await client.send(new CreateTableCommand(toCreateTableInput(old, prefix)));
    await createDocClient(client).send(
      new PutCommand({
        TableName: emailsTable,
        Item: { messageId: 'm1', disposition: 'unparsed', waiting: 'unparsed', internalDate: 1 },
      }),
    );
  });

  afterAll(async () => {
    await deleteTables(client, prefix);
    client.destroy();
  });

  it('adds the missing GSI, keeps the data, and is idempotent', async () => {
    const first = await createTables(client, prefix);
    expect(first.find((r) => r.name === emailsTable)).toEqual({
      name: emailsTable,
      status: 'updated',
      indexesAdded: ['byWaiting'],
    });
    // The other tables didn't exist, so they were created whole.
    expect(first.filter((r) => r.status === 'created')).toHaveLength(Object.keys(TABLES).length - 1);

    const desc = await client.send(new DescribeTableCommand({ TableName: emailsTable }));
    expect(desc.Table?.GlobalSecondaryIndexes?.map((i) => i.IndexName).sort()).toEqual(['byDisposition', 'byWaiting']);
    expect(desc.Table?.ItemCount ?? 1).toBeGreaterThan(0);

    // DynamoDB backfills the new index from the item already stored.
    const out = await createDocClient(client).send(
      new QueryCommand({
        TableName: emailsTable,
        IndexName: 'byWaiting',
        KeyConditionExpression: 'waiting = :w',
        ExpressionAttributeValues: { ':w': 'unparsed' },
      }),
    );
    expect(out.Items?.map((i) => String(i.messageId))).toEqual(['m1']);

    const second = await createTables(client, prefix);
    expect(second.every((r) => r.status === 'exists')).toBe(true);
  });
});
