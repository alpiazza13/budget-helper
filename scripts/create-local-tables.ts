/**
 * `pnpm db:create-tables [--env <file>]`
 *
 * Creates the app's tables in DynamoDB Local from the shared definitions (packages/adapters/src/dynamo/tables.ts).
 * An existing table keeps its data; only the GSIs it lacks are added (e.g. `byWaiting`, item 3 before Stage 8), so
 * it is safe to re-run. Refuses any endpoint that isn't localhost.
 */
import { parseArgs } from 'node:util';
import { createDynamoClient, createTables, dynamoOptions } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit, requireLocalEndpointOrExit } from './lib/data-env.js';

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const config = loadDataEnvOrExit(values.env);
requireLocalEndpointOrExit(config, 'db:create-tables');

console.log(`Creating ${describeTarget(config)}`);
const client = createDynamoClient(dynamoOptions(config));
try {
  for (const r of await createTables(client, config.TABLE_PREFIX)) {
    const added = r.indexesAdded === undefined ? '' : ` (added index ${r.indexesAdded.join(', ')})`;
    console.log(`  ${r.name}: ${r.status}${added}`);
  }
} finally {
  client.destroy();
}
