/**
 * The CDK app (`pnpm cdk <command>`, DEPLOY.md). Reads `.env.aws` only for `ALARM_EMAIL`, `WEB_DOMAIN`, `GITHUB_REPO`
 * and to check its `TABLE_PREFIX` matches; every other private value stays in SSM (ADR-0029). Needs the web app built
 * first (`pnpm build:web`). Prints key names only, never values.
 *
 * The Deploy stack (GitHub's trust) is built only on the owner's machine with `GITHUB_REPO` set, never inside GitHub
 * Actions, so the pipeline doesn't deploy it by accident (ADR-0030). Inside GitHub Actions `WEB_DOMAIN` is required: a
 * synth without it would take the custom domain off CloudFront.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { TABLES, checkConfig, formatStatus } from '@budget-helper/adapters';
import { App } from 'aws-cdk-lib';
import { AppStack } from './app-stack.js';
import { CertStack } from './cert-stack.js';
import { DataStack } from './data-stack.js';
import { DeployStack } from './deploy-stack.js';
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
// The keys this app reads, checked with the config's own rules (key names and reasons only, never values).
const invalid = checkConfig(env).filter(
  (s) => ['ALARM_EMAIL', 'WEB_DOMAIN', 'GITHUB_REPO'].includes(s.key) && s.status === 'invalid',
);
if (invalid.length > 0) fail(`Fix in ${envFile}:\n${invalid.map((s) => `  ${formatStatus(s)}`).join('\n')}`);
if (!existsSync(resolve(WEB_DIST, 'index.html'))) fail('No web build: run `pnpm build:web` first.');
const webDomain = env.WEB_DOMAIN?.trim() || undefined;
const inGitHubActions = process.env.GITHUB_ACTIONS === 'true';
if (inGitHubActions && webDomain === undefined) fail('WEB_DOMAIN must be set for a pipeline deploy (ADR-0030).');

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const stackEnv = account === undefined ? { region: REGION } : { account, region: REGION };
const data = new DataStack(app, STACK_NAMES.data, { env: stackEnv, tablePrefix: TABLE_PREFIX });
const cert =
  webDomain === undefined ? undefined : new CertStack(app, STACK_NAMES.cert, { env: stackEnv, domain: webDomain });
new AppStack(app, STACK_NAMES.app, {
  env: stackEnv,
  tablePrefix: TABLE_PREFIX,
  ssmPrefix: SSM_PREFIX,
  tables: data.tables,
  blobBucket: data.blobBucket,
  alarmEmail,
  webDist: WEB_DIST,
  ...(cert && webDomain !== undefined && { web: { domain: webDomain, certificate: cert.certificate } }),
});
const githubRepo = env.GITHUB_REPO?.trim() || undefined;
if (githubRepo !== undefined && !inGitHubActions) {
  new DeployStack(app, STACK_NAMES.deploy, {
    env: stackEnv,
    githubRepo,
    metaTableName: `${TABLE_PREFIX}${TABLES.meta.name}`,
  });
}
