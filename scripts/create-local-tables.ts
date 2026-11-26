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
  const results = await createTables(client, config.TABLE_PREFIX);
  for (const r of results) {
    const added = r.indexesAdded === undefined ? '' : ` (added index ${r.indexesAdded.join(', ')})`;
    console.log(`  ${r.name}: ${r.status}${added}`);
  }
  // A new index holds only items written since; a backfill migration fills it (e.g. byWaiting, ADR-0024). Without
  // it, older items are silently missing from the index's listings.
  if (results.some((r) => r.status === 'updated')) {
    console.log('An index was added to an existing table: run `pnpm migrate` now to backfill it.');
  }
} finally {
  client.destroy();
}
