/** Creating and deleting tables: DynamoDB Local (`pnpm db:*`) and the integration tests only. AWS tables are CDK's. */
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  UpdateTableCommand,
  waitUntilTableExists,
  waitUntilTableNotExists,
  type DynamoDBClient,
  type TableDescription,
} from '@aws-sdk/client-dynamodb';
import { attributeDefinitions, TABLE_KEYS, TABLES, toCreateTableInput, toIndexInput, type TableDef } from './tables.js';

export interface TableResult {
  name: string;
  /** `updated`: the table existed and was missing GSIs, now added (named in `indexesAdded`). */
  status: 'created' | 'exists' | 'updated' | 'deleted' | 'absent';
  indexesAdded?: string[];
}

async function describeTable(client: DynamoDBClient, name: string): Promise<TableDescription | undefined> {
  try {
    return (await client.send(new DescribeTableCommand({ TableName: name }))).Table;
  } catch (e) {
    if (e instanceof ResourceNotFoundException) return undefined;
    throw e;
  }
}

async function exists(client: DynamoDBClient, name: string): Promise<boolean> {
  return (await describeTable(client, name)) !== undefined;
}

const WAIT = { maxWaitTime: 60, minDelay: 1, maxDelay: 2 };

/** Poll until the table and every one of its GSIs is ACTIVE (a new GSI backfills first), at most WAIT.maxWaitTime. */
async function waitUntilActive(client: DynamoDBClient, name: string): Promise<void> {
  const deadline = Date.now() + WAIT.maxWaitTime * 1000;
  for (;;) {
    const t = await describeTable(client, name);
    const active =
      t?.TableStatus === 'ACTIVE' && (t.GlobalSecondaryIndexes ?? []).every((i) => i.IndexStatus === 'ACTIVE');
    if (active) return;
    if (Date.now() > deadline) throw new Error(`${name} did not become ACTIVE in ${String(WAIT.maxWaitTime)} s`);
    await new Promise((r) => setTimeout(r, WAIT.minDelay * 1000));
  }
}

/**
 * Add the GSIs of `def` that the existing table lacks, one `UpdateTable` each (DynamoDB creates one GSI per call),
 * waiting for each to be ACTIVE. Existing GSIs are left as they are. DynamoDB fills a new GSI from the items already
 * stored. Returns the names added.
 */
async function addMissingIndexes(
  client: DynamoDBClient,
  name: string,
  def: TableDef,
  table: TableDescription,
): Promise<string[]> {
  const have = new Set((table.GlobalSecondaryIndexes ?? []).map((i) => i.IndexName));
  const attrs = attributeDefinitions(def);
  const added: string[] = [];
  for (const index of def.indexes) {
    if (have.has(index.name)) continue;
    const keys = new Set([index.partitionKey.name, index.sortKey?.name]);
    await client.send(
      new UpdateTableCommand({
        TableName: name,
        AttributeDefinitions: attrs.filter((a) => keys.has(a.AttributeName)),
        GlobalSecondaryIndexUpdates: [{ Create: toIndexInput(index) }],
      }),
    );
    await waitUntilActive(client, name);
    added.push(index.name);
  }
  return added;
}

/**
 * Create any of the app's tables that don't exist yet, and add any GSI an existing table lacks (so local tables don't
 * drift from `TABLES`). Nothing else about an existing table is changed, and its data is kept. Safe to re-run.
 */
export async function createTables(client: DynamoDBClient, prefix: string): Promise<TableResult[]> {
  const results: TableResult[] = [];
  for (const key of TABLE_KEYS) {
    const def: TableDef = TABLES[key];
    const input = toCreateTableInput(def, prefix);
    const name = input.TableName ?? '';
    const existing = await describeTable(client, name);
    if (existing) {
      const indexesAdded = await addMissingIndexes(client, name, def, existing);
      results.push(indexesAdded.length > 0 ? { name, status: 'updated', indexesAdded } : { name, status: 'exists' });
      continue;
    }
    await client.send(new CreateTableCommand(input));
    await waitUntilTableExists({ client, ...WAIT }, { TableName: name });
    results.push({ name, status: 'created' });
  }
  return results;
}

/** Delete the app's tables under `prefix` (destroys their data). */
export async function deleteTables(client: DynamoDBClient, prefix: string): Promise<TableResult[]> {
  const results: TableResult[] = [];
  for (const key of TABLE_KEYS) {
    const name = `${prefix}${TABLES[key].name}`;
    if (!(await exists(client, name))) {
      results.push({ name, status: 'absent' });
      continue;
    }
    await client.send(new DeleteTableCommand({ TableName: name }));
    await waitUntilTableNotExists({ client, ...WAIT }, { TableName: name });
    results.push({ name, status: 'deleted' });
  }
  return results;
}
