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

/*
 * Exported from the package root so scripts' tests can use it (deep workspace imports are banned by lint). It has no
 * side effects at import time: the env is read only when a function is called, so importing it from app code is
 * harmless.
 */

/** The test endpoint; throws unless it is on this machine. */
export function testDynamoEndpoint(): string {
  const endpoint = process.env.DYNAMODB_TEST_ENDPOINT ?? 'http://localhost:8000';
  if (!isLocalEndpoint(endpoint)) throw new Error('DYNAMODB_TEST_ENDPOINT must be a localhost URL');
  return endpoint;
}

/** True if DynamoDB Local answers. Throws if it doesn't and `DYNAMODB_TESTS=required`. */
export async function localDynamoAvailable(): Promise<boolean> {
  const endpoint = testDynamoEndpoint();
  let up: boolean;
  try {
    // Any HTTP response means the server is up (DynamoDB Local answers a bare GET with 400).
    await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
    up = true;
  } catch {
    up = false;
  }
  if (!up && process.env.DYNAMODB_TESTS === 'required') {
    throw new Error(`DynamoDB Local is not reachable at ${endpoint} and DYNAMODB_TESTS=required`);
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
  const client = createDynamoClient({ region: 'us-east-1', endpoint: testDynamoEndpoint() });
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
