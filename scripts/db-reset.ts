/**
 * `pnpm db:reset --yes [--env <file>]`
 *
 * Deletes and recreates the app's tables in DynamoDB Local: ALL LOCAL DATA under `TABLE_PREFIX` is lost (users,
 * suggestions, sync cursor, …). Blobs in `.data/blobs` are left alone. Refuses any endpoint that isn't localhost,
 * and does nothing without `--yes`.
 */
import { parseArgs } from 'node:util';
import { createDynamoClient, createTables, deleteTables, dynamoOptions } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit, requireLocalEndpointOrExit } from './lib/data-env.js';

const { values } = parseArgs({ options: { env: { type: 'string' }, yes: { type: 'boolean', default: false } } });
const config = loadDataEnvOrExit(values.env);
requireLocalEndpointOrExit(config, 'db:reset');

if (!values.yes) {
  console.error(`This deletes all data in ${describeTarget(config)}. Re-run with --yes to confirm.`);
  process.exit(1);
}

console.log(`Resetting ${describeTarget(config)}`);
const client = createDynamoClient(dynamoOptions(config));
try {
  for (const r of await deleteTables(client, config.TABLE_PREFIX)) console.log(`  ${r.name}: ${r.status}`);
  for (const r of await createTables(client, config.TABLE_PREFIX)) console.log(`  ${r.name}: ${r.status}`);
  console.log('Done. Re-add yourself with `pnpm users:add`.');
} finally {
  client.destroy();
}
