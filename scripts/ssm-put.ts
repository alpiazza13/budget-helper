/**
 * `pnpm ssm:put [--env .env.aws] [--dry-run]`: write the Lambdas' config to SSM Parameter Store (Stage 9a, ADR-0029).
 *
 * Every key placed in SSM (`AWS_PLACEMENT`) and set in the env file becomes a SecureString (AWS-managed key) at
 * `/budget-helper/prod/<shared|api|sync>/<KEY>`; the service-account key file becomes `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`.
 * Parameters directly under a scope path that the file no longer sets are deleted, so SSM matches the file; nothing
 * else under the prefix is read or touched. Each Lambda's view is
 * validated first (see `lib/ssm-plan.ts`). Prints parameter names and create/update/unchanged/delete only, never values.
 *
 * Lambdas read SSM once per cold start: after a change, warm ones keep the old values until they restart (DEPLOY.md,
 * "Changing config").
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DeleteParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { AWS_PROD } from '@budget-helper/adapters';
import { REPO_ROOT, readEnvFile } from './lib/env-file.js';
import { MANAGED_PATHS, diffParameters, planParameters } from './lib/ssm-plan.js';

const { values } = parseArgs({ options: { env: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
const envPath = resolve(values.env ?? resolve(REPO_ROOT, AWS_PROD.envFile));
const env = readEnvFile(envPath);
if (!env) {
  console.error(`No env file at ${envPath} (docs/DEPLOY.md).`);
  process.exit(1);
}

const baseDir = dirname(envPath);
const plan = planParameters(env, (p) => readFileSync(isAbsolute(p) ? p : resolve(baseDir, p), 'utf8'));
if (!plan.ok) {
  console.error('Not written; fix these in the env file first:');
  for (const p of plan.problems) console.error(`  ${p}`);
  process.exit(1);
}

const client = new SSMClient({
  region: env.AWS_REGION ?? AWS_PROD.region,
  ...(env.AWS_PROFILE ? { profile: env.AWS_PROFILE } : {}),
});

/** Run an SSM call; on failure print only the error's name and what was being done (never the SDK's error object). */
async function attempt<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    console.error(`SSM ${what} failed: ${name}${name.includes('Token') ? ' (aws sso login --profile …?)' : ''}`);
    client.destroy();
    process.exit(1);
  }
}

// Only the scope paths, not recursively: what the Lambdas read, and all ssm:put may delete from.
const stored = new Map<string, string>();
for (const path of MANAGED_PATHS) {
  let token: string | undefined;
  do {
    const page = await attempt(`read of ${path}`, () =>
      client.send(
        new GetParametersByPathCommand({
          Path: path,
          Recursive: false,
          WithDecryption: true,
          ...(token !== undefined && { NextToken: token }),
        }),
      ),
    );
    for (const p of page.Parameters ?? []) if (p.Name !== undefined) stored.set(p.Name, p.Value ?? '');
    token = page.NextToken;
  } while (token !== undefined);
}

const changes = diffParameters(plan.parameters, stored);
const byName = new Map(plan.parameters.map((p) => [p.name, p]));
const dryRun = values['dry-run'] === true;
console.log(`${dryRun ? '(dry run) ' : ''}SSM ${AWS_PROD.ssmPrefix} in ${env.AWS_REGION ?? AWS_PROD.region}:`);
for (const c of changes) {
  console.log(`  ${c.action.padEnd(9)} ${c.name}`);
  if (dryRun || c.action === 'unchanged') continue;
  if (c.action === 'delete') {
    await attempt(`delete of ${c.name}`, () => client.send(new DeleteParameterCommand({ Name: c.name })));
    continue;
  }
  const p = byName.get(c.name);
  if (p === undefined) continue;
  await attempt(`write of ${p.name}`, () =>
    client.send(
      new PutParameterCommand({
        Name: p.name,
        Value: p.value,
        Type: 'SecureString',
        Tier: 'Standard',
        Overwrite: true,
      }),
    ),
  );
}
const changed = changes.filter((c) => c.action !== 'unchanged').length;
console.log(
  dryRun
    ? `${String(changed)} change(s) would be made.`
    : `${String(changed)} change(s) made. Warm Lambdas keep the old values until they restart (DEPLOY.md "Changing config").`,
);
client.destroy();
