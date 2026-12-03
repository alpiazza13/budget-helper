/**
 * `pnpm lambdas:stop | lambdas:start | lambdas:status [--env .env.aws]` (Stage 9b; DEPLOY "A deploy that bumps a
 * schema version"). Stops or starts both AWS Lambdas by their reserved concurrency (0 = AWS starts no new run), finding
 * them from `BudgetHelper-App`'s outputs. `stop` then waits a 45 s grace for requests already in flight and then until
 * no sync run holds `lock#sync`, so a migration can't race a run that was already going. Uses the env file's AWS
 * profile. Prints which Lambda and its state, nothing else.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  LambdaClient,
  PutFunctionConcurrencyCommand,
} from '@aws-sdk/client-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { AWS_PROD, createPersistence } from '@budget-helper/adapters';
import { loadDataEnvOrExit } from './lib/data-env.js';
import { REPO_ROOT } from './lib/env-file.js';
import {
  STOP_GRACE_MS,
  SYNC_WAIT_LIMIT_MS,
  SYNC_WAIT_POLL_MS,
  describeConcurrency,
  functionNamesFrom,
  syncLeaseHeld,
  type LambdaRole,
} from './lib/lambdas-cli.js';

const { values, positionals } = parseArgs({ options: { env: { type: 'string' } }, allowPositionals: true });
const command = positionals[0];
if (command !== 'stop' && command !== 'start' && command !== 'status') {
  console.error('Usage: pnpm lambdas:stop | lambdas:start | lambdas:status [--env .env.aws]');
  process.exit(1);
}
const config = loadDataEnvOrExit(values.env ?? resolve(REPO_ROOT, AWS_PROD.envFile));
if (config.TABLE_PREFIX !== AWS_PROD.tablePrefix || config.DYNAMODB_ENDPOINT !== undefined) {
  console.error(`This is for the AWS Lambdas: the env file must have TABLE_PREFIX=${AWS_PROD.tablePrefix}.`);
  process.exit(1);
}
const aws = { region: AWS_PROD.region, ...(config.AWS_PROFILE ? { profile: config.AWS_PROFILE } : {}) };
const cfn = new CloudFormationClient(aws);
const lambda = new LambdaClient(aws);

/** Run an AWS call; on failure print only the error's name (never the SDK's error object, which can hold ARNs). */
async function attempt<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    console.error(`${what} failed: ${name}${name.includes('Token') ? ' (aws sso login --profile …?)' : ''}`);
    process.exit(1);
  }
}

const stacks = await attempt('Reading the App stack', () =>
  cfn.send(new DescribeStacksCommand({ StackName: 'BudgetHelper-App' })),
);
let names: Record<LambdaRole, string>;
try {
  names = functionNamesFrom(stacks.Stacks?.[0]?.Outputs ?? []);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const roles: LambdaRole[] = ['sync', 'api'];
for (const role of roles) {
  const FunctionName = names[role];
  if (command === 'stop') {
    await attempt(`Stopping ${role}`, () =>
      lambda.send(new PutFunctionConcurrencyCommand({ FunctionName, ReservedConcurrentExecutions: 0 })),
    );
  } else if (command === 'start') {
    await attempt(`Starting ${role}`, () => lambda.send(new DeleteFunctionConcurrencyCommand({ FunctionName })));
  }
  const now = await attempt(`Reading ${role}`, () => lambda.send(new GetFunctionConcurrencyCommand({ FunctionName })));
  console.log(`${role.padEnd(5)} ${describeConcurrency(now.ReservedConcurrentExecutions)}`);
}

if (command === 'stop') {
  // Runs already started carry on. First a fixed grace: an API request in flight (approve writes data, up to 29 s) and
  // a sync that started but hasn't taken lock#sync yet (cold start, config) must be done or holding the lease.
  console.log(`Waiting ${String(STOP_GRACE_MS / 1000)} s for requests already in flight…`);
  await new Promise((r) => setTimeout(r, STOP_GRACE_MS));
  // Then wait until no sync run holds its lease before anything is migrated.
  const p = createPersistence(config);
  const deadline = Date.now() + SYNC_WAIT_LIMIT_MS;
  try {
    for (;;) {
      const out = await attempt('Reading lock#sync', () =>
        p.ctx.doc.send(
          new GetCommand({ TableName: p.ctx.tables.meta, Key: { pk: 'lock#sync' }, ConsistentRead: true }),
        ),
      );
      if (!syncLeaseHeld(out.Item, Date.now())) {
        console.log('No sync run in progress: safe to migrate.');
        break;
      }
      if (Date.now() > deadline) {
        console.error(
          `A sync run still holds lock#sync after ${String(SYNC_WAIT_LIMIT_MS / 60_000)} minutes: check the sync logs (RUNBOOK) before migrating.`,
        );
        process.exitCode = 1;
        break;
      }
      console.log('Waiting for the sync run in progress to finish…');
      await new Promise((r) => setTimeout(r, SYNC_WAIT_POLL_MS));
    }
  } finally {
    p.client.destroy();
  }
}
