/** Creating and deleting tables: DynamoDB Local (`pnpm db:*`) and the integration tests only. AWS tables are CDK's. */
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  waitUntilTableExists,
  waitUntilTableNotExists,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { TABLE_KEYS, TABLES, toCreateTableInput, type TableDef } from './tables.js';

export interface TableResult {
  name: string;
  status: 'created' | 'exists' | 'deleted' | 'absent';
}

async function exists(client: DynamoDBClient, name: string): Promise<boolean> {
  try {
    await client.send(new DescribeTableCommand({ TableName: name }));
    return true;
  } catch (e) {
    if (e instanceof ResourceNotFoundException) return false;
    throw e;
  }
}

const WAIT = { maxWaitTime: 60, minDelay: 1, maxDelay: 2 };

/** Create any of the app's tables that don't exist yet. Existing tables are left as they are. */
export async function createTables(client: DynamoDBClient, prefix: string): Promise<TableResult[]> {
  const results: TableResult[] = [];
  for (const key of TABLE_KEYS) {
    const def: TableDef = TABLES[key];
    const input = toCreateTableInput(def, prefix);
    const name = input.TableName ?? '';
    if (await exists(client, name)) {
      results.push({ name, status: 'exists' });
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
