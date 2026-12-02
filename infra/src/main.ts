/**
 * The CDK app (`pnpm cdk <command>`, DEPLOY.md). Reads `.env.aws` only for `ALARM_EMAIL` and to check its
 * `TABLE_PREFIX` matches; every other private value stays in SSM (ADR-0029). Needs the web app built first
 * (`pnpm build:web`). Prints key names only, never values.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { App } from 'aws-cdk-lib';
import { AppStack } from './app-stack.js';
import { DataStack } from './data-stack.js';
import { REGION, REPO_ROOT, SSM_PREFIX, STACK_NAMES, TABLE_PREFIX, WEB_DIST } from './settings.js';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const envFile = resolve(REPO_ROOT, process.env.BH_ENV_FILE ?? '.env.aws');
if (!existsSync(envFile)) fail(`No ${envFile}: the CDK app reads ALARM_EMAIL from it (docs/DEPLOY.md).`);
const env = parseEnv(readFileSync(envFile, 'utf8'));
const alarmEmail = env.ALARM_EMAIL?.trim();
if (!alarmEmail) fail(`ALARM_EMAIL is not set in ${envFile} (docs/DEPLOY.md).`);
if (env.TABLE_PREFIX !== TABLE_PREFIX) fail(`TABLE_PREFIX in ${envFile} must be ${TABLE_PREFIX} (the AWS tables).`);
if (!existsSync(resolve(WEB_DIST, 'index.html'))) fail('No web build: run `pnpm build:web` first.');

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const stackEnv = account === undefined ? { region: REGION } : { account, region: REGION };
const data = new DataStack(app, STACK_NAMES.data, { env: stackEnv, tablePrefix: TABLE_PREFIX });
new AppStack(app, STACK_NAMES.app, {
  env: stackEnv,
  tablePrefix: TABLE_PREFIX,
  ssmPrefix: SSM_PREFIX,
  tables: data.tables,
  blobBucket: data.blobBucket,
  alarmEmail,
  webDist: WEB_DIST,
});
