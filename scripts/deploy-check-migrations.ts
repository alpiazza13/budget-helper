/**
 * `pnpm deploy:check-migrations [--profile <name>]`: the deploy job's migration guard (Stage 9b; `lib/deploy-guard.ts`).
 * Exits 1 unless every migration in scripts/migrations/ is recorded as applied in the AWS Meta table.
 *
 * In GitHub Actions it runs with the deploy role's credentials (GetItem on `migration#*` keys of `bh-prod-Meta`, key
 * attribute only); from the laptop, pass `--profile budget-helper`. Reads no env file and prints migration ids and
 * the error's name only.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { AWS_PROD, TABLES } from '@budget-helper/adapters';
import { checkMigrationsRecorded, describeGuard } from './lib/deploy-guard.js';
import { REPO_ROOT } from './lib/env-file.js';
import { discoverMigrations } from './lib/migrations.js';

const { values } = parseArgs({ options: { profile: { type: 'string' } } });
const table = `${AWS_PROD.tablePrefix}${TABLES.meta.name}`;
const client = new DynamoDBClient({
  region: AWS_PROD.region,
  ...(values.profile ? { profile: values.profile } : {}),
});
const doc = DynamoDBDocumentClient.from(client);

try {
  const files = await discoverMigrations(join(REPO_ROOT, 'scripts', 'migrations'));
  console.log(`Checking ${String(files.length)} migration(s) against ${table} (AWS ${AWS_PROD.region})`);
  const result = await checkMigrationsRecorded(
    files.map((f) => f.id),
    async (id) => {
      const out = await doc.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `migration#${id}` },
          ProjectionExpression: '#pk',
          ExpressionAttributeNames: { '#pk': 'pk' },
          ConsistentRead: true,
        }),
      );
      return out.Item !== undefined;
    },
  );
  const { ok, lines } = describeGuard(result);
  for (const line of lines) (ok ? console.log : console.error)(line);
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  const name = e instanceof Error ? e.name : 'Error';
  console.error(`Migration check failed: ${name}. Nothing was deployed.`);
  process.exitCode = 1;
} finally {
  client.destroy();
}
