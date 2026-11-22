/**
 * Integration-test support for DynamoDB Local (owner decision, Stage 3):
 * - Tests run against `DYNAMODB_TEST_ENDPOINT` (default `http://localhost:8000`), never against `.env`'s settings and
 *   never with real credentials, and the endpoint must be on this machine.
 * - Each test file gets its own random table prefix (`bhtest-<ulid>-`), so tests never touch `bh-dev-` data and files
 *   can run in parallel.
 * - If DynamoDB Local isn't reachable the tests are skipped with a notice, unless `DYNAMODB_TESTS=required` (CI),
 *   where that is an error.
 */
import { createDocClient, createDynamoClient, isLocalEndpoint } from '../aws.js';
import { newId } from '../ids.js';
import { createTables, deleteTables } from './admin.js';
import type { DynamoContext } from './context.js';
import { tableNames } from './tables.js';

const ENDPOINT = process.env.DYNAMODB_TEST_ENDPOINT ?? 'http://localhost:8000';

/** True if DynamoDB Local answers. Throws if it doesn't and `DYNAMODB_TESTS=required`. */
export async function localDynamoAvailable(): Promise<boolean> {
  if (!isLocalEndpoint(ENDPOINT)) throw new Error('DYNAMODB_TEST_ENDPOINT must be a localhost URL');
  let up: boolean;
  try {
    // Any HTTP response means the server is up (DynamoDB Local answers a bare GET with 400).
    await fetch(ENDPOINT, { signal: AbortSignal.timeout(1500) });
    up = true;
  } catch {
    up = false;
  }
  if (!up && process.env.DYNAMODB_TESTS === 'required') {
    throw new Error(`DynamoDB Local is not reachable at ${ENDPOINT} and DYNAMODB_TESTS=required`);
  }
  // The "skipped" notice is printed once per run by scripts/vitest-global-setup.ts.
  return up;
}

export interface TestTables {
  ctx: DynamoContext;
  prefix: string;
  drop(): Promise<void>;
}

/** Create a fresh set of the app's tables under a random prefix. Call `drop()` in `afterAll`. */
export async function createTestTables(): Promise<TestTables> {
  const client = createDynamoClient({ region: 'us-east-1', endpoint: ENDPOINT });
  const prefix = `bhtest-${newId().toLowerCase()}-`;
  await createTables(client, prefix);
  return {
    ctx: { doc: createDocClient(client), tables: tableNames(prefix) },
    prefix,
    drop: async () => {
      await deleteTables(client, prefix);
      client.destroy();
    },
  };
}

export const testDynamoEndpoint = ENDPOINT;
