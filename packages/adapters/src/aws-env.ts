/**
 * Config on AWS (Stage 9a, ADR-0029): where every config key lives, and the cold-start loader that reads a Lambda's
 * SSM parameters and merges them with its environment.
 *
 * - `lambda`: set by CDK as a Lambda environment variable. Only values CDK derives itself (table prefix, bucket,
 *   function name, runtime), never a secret or private value, so nothing private is in a CloudFormation template.
 * - `ssm`: a SecureString (AWS-managed key) at `<prefix>/<scope>/<KEY>`, written by `pnpm ssm:put` from `.env.aws`.
 *   `shared` is read by both Lambdas, `api` only by the API Lambda, `sync` only by the sync Lambda (the AI key: the
 *   API Lambda makes no AI call on AWS, since "Sync now" invokes the sync Lambda).
 * - `not_on_aws`: local-only keys (`ssm:put` skips them). The service-account key file becomes
 *   `GOOGLE_SERVICE_ACCOUNT_KEY_JSON` instead.
 *
 * Values are never logged or put in error messages; parameter names (key names) are.
 */
import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';
import { API_CONFIG_KEYS, PRIVATE_KEYS, SECRET_KEYS, SYNC_CONFIG_KEYS, type ConfigKey, type RawEnv } from './config.js';

export class AwsEnvError extends Error {
  override readonly name = 'AwsEnvError';
}

/**
 * The one AWS environment (DEPLOY.md), shared by `infra/` and the AWS CLIs (`ssm:put`), so they can't disagree.
 * Names only, nothing private.
 */
export const AWS_PROD = {
  region: 'us-east-1',
  /** Must equal `TABLE_PREFIX` in `.env.aws`. */
  tablePrefix: 'bh-prod-',
  ssmPrefix: '/budget-helper/prod',
  envFile: '.env.aws',
  /** Objects `pnpm blobs:check` writes in the raw-email bucket; the bucket expires them after a day. Never `emails/`. */
  blobCheckPrefix: 'checks/',
} as const;

export type SsmScope = 'shared' | 'api' | 'sync';
export type Placement = { where: 'lambda' } | { where: 'ssm'; scope: SsmScope } | { where: 'not_on_aws' };

const lambda: Placement = { where: 'lambda' };
const shared: Placement = { where: 'ssm', scope: 'shared' };
const api: Placement = { where: 'ssm', scope: 'api' };
const sync: Placement = { where: 'ssm', scope: 'sync' };
const local: Placement = { where: 'not_on_aws' };

/** Every config key, placed. A `Record` over `ConfigKey`, so a new key doesn't compile until it is placed. */
export const AWS_PLACEMENT: Readonly<Record<ConfigKey, Placement>> = {
  // Runtime: CDK sets NODE_ENV=production; API_PORT is required by the API config but unused in Lambda.
  NODE_ENV: lambda,
  APP_BASE_URL: api, // the CloudFront (later custom-domain) origin: known only after the first deploy
  API_PORT: lambda,
  TZ_LOCAL: local, // read only by the full `loadConfig`, which no Lambda uses
  SELF_NAMES: shared,
  SELF_EMAILS: shared,
  PARTNER_NAMES: shared,
  VENMO_DIRECT_OWNER: shared,
  PARTNER_REVIEW_LABEL: api,
  PARTNER_TAB_LABEL: api,
  APP_NAME: api,
  GMAIL_ACCOUNT: shared,
  GMAIL_OAUTH_CLIENT_ID: shared,
  GMAIL_OAUTH_CLIENT_SECRET: shared,
  GMAIL_REFRESH_TOKEN: shared,
  GMAIL_RESOLVE_ACTION: shared,
  INGEST_SENDERS: local, // used by the fixture scrubber only
  CALCIO_SUBJECT_REGEX: shared,
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: local, // ssm:put stores the file's JSON as GOOGLE_SERVICE_ACCOUNT_KEY_JSON
  GOOGLE_SERVICE_ACCOUNT_KEY_JSON: shared,
  BUDGET_SPREADSHEET_ID: shared,
  TAB_SPENDING_TITLE: shared,
  TAB_PARTNER_SPENDING_TITLE: shared,
  TAB_CALCIO_TITLE: shared,
  // Part of the Sheets config both Lambdas load (sync never writes this tab; ADR-0032).
  TAB_MFA_MONEY_TITLE: shared,
  // Sync's grocery_store warning and the API's /meta/tabs both read the store list (issue #43).
  TAB_GROCERY_STORES_TITLE: shared,
  MFA_MONEY_OWES_HEADERS: shared,
  CARD_ROUTES: shared,
  LOGIN_OAUTH_CLIENT_ID: api,
  LOGIN_OAUTH_CLIENT_SECRET: api,
  SESSION_JWT_SECRET: api,
  AWS_REGION: local, // the Lambda runtime sets it
  AWS_PROFILE: local, // Lambdas use their role
  DYNAMODB_ENDPOINT: local,
  TABLE_PREFIX: lambda,
  BLOB_STORE: lambda,
  BLOB_FS_DIR: local,
  BLOB_S3_BUCKET: lambda,
  SUGGESTER: sync, // the API Lambda gets SUGGESTER=off from CDK
  ANTHROPIC_API_KEY: sync,
  ANTHROPIC_MODEL_ID: sync,
  SYNC_FUNCTION_NAME: lambda,
  ALARM_EMAIL: local, // read by infra/ at synth time
  WEB_DOMAIN: local, // read by infra/ at synth time; the Lambdas get APP_BASE_URL
  GITHUB_REPO: local, // read by infra/ at synth time (the Deploy stack's OIDC trust)
  LIVE_TESTS: local,
};

/** The SSM scopes each Lambda reads. */
export const LAMBDA_SCOPES = { api: ['shared', 'api'], sync: ['shared', 'sync'] } as const satisfies Record<
  string,
  readonly SsmScope[]
>;
export type LambdaName = keyof typeof LAMBDA_SCOPES;

/**
 * SSM-placed keys that one Lambda gets from CDK instead, with a fixed value: the API Lambda runs with the AI off
 * (`SUGGESTER=off`), so it never needs the AI key. Its SSM scopes don't include the key's, so there's no overlap.
 */
export const LAMBDA_ENV_OVERRIDES: Readonly<Record<LambdaName, Partial<Record<ConfigKey, string>>>> = {
  api: { SUGGESTER: 'off' },
  sync: {},
};

/**
 * Fixed `lambda`-placed values CDK sets, shared by `infra` and `ssm:put`'s validation so they can't drift apart. The
 * API config requires `NODE_ENV=production` on Lambda and a port it doesn't use there.
 */
export const LAMBDA_FIXED_ENV: Readonly<Record<LambdaName, Partial<Record<ConfigKey, string>>>> = {
  api: { NODE_ENV: 'production', API_PORT: '8787' },
  sync: {},
};

/** Keys a Lambda's config needs, for the placement test and `ssm:put`'s summary. */
export const LAMBDA_CONFIG_KEYS: Readonly<Record<LambdaName, readonly ConfigKey[]>> = {
  api: API_CONFIG_KEYS,
  sync: SYNC_CONFIG_KEYS,
};

/** Keys that must never be a Lambda environment variable (they'd be in the CloudFormation template). */
export const NEVER_IN_LAMBDA_ENV: readonly ConfigKey[] = [...SECRET_KEYS, ...PRIVATE_KEYS];

/** `/budget-helper/prod`: letters, digits, `-` and `_` per segment, no trailing slash. */
const PREFIX_PATTERN = /^(\/[A-Za-z0-9_-]+)+$/;

/**
 * `<prefix>/<scope>`: the path `GetParametersByPath` reads for one scope, in AWS's documented form (no trailing slash),
 * which is also the IAM resource `parameter<path>` the Lambda's role is granted.
 */
export function ssmScopePath(prefix: string, scope: SsmScope): string {
  if (!PREFIX_PATTERN.test(prefix)) throw new AwsEnvError('invalid SSM prefix');
  return `${prefix}/${scope}`;
}

export function ssmParameterName(prefix: string, scope: SsmScope, key: ConfigKey): string {
  return `${ssmScopePath(prefix, scope)}/${key}`;
}

/** One page of `GetParametersByPath`: names and decrypted values. A port, so tests need no AWS. */
export type ParametersByPath = (
  path: string,
  nextToken: string | undefined,
) => Promise<{ parameters: { name: string; value: string }[]; nextToken?: string }>;

export function ssmParametersByPath(client: SSMClient = new SSMClient({})): ParametersByPath {
  return async (path, nextToken) => {
    const res = await client.send(
      new GetParametersByPathCommand({
        Path: path,
        Recursive: false,
        WithDecryption: true,
        ...(nextToken !== undefined && { NextToken: nextToken }),
      }),
    );
    return {
      parameters: (res.Parameters ?? []).map((p) => ({ name: p.Name ?? '', value: p.Value ?? '' })),
      ...(res.NextToken !== undefined && { nextToken: res.NextToken }),
    };
  };
}

/** The Lambda environment variable CDK sets to the SSM prefix (`/budget-helper/prod`). Not a config key. */
export const SSM_PREFIX_ENV = 'SSM_PREFIX';

/** For the Lambda handlers: `loadAwsEnv` with the real SSM client and the prefix from `SSM_PREFIX`. */
export function loadLambdaEnv(lambda: LambdaName, env: RawEnv): Promise<Record<string, string | undefined>> {
  const prefix = env[SSM_PREFIX_ENV];
  if (prefix === undefined || prefix === '') throw new AwsEnvError(`${SSM_PREFIX_ENV} must be set in the Lambda`);
  return loadAwsEnv({ lambda, prefix, env, getByPath: ssmParametersByPath() });
}

/**
 * Read `<prefix>/<scope>/*` for each of the Lambda's scopes and merge them with the Lambda's environment. A key found
 * both in SSM and in the environment, or a parameter not placed in that scope (unknown, misplaced, or another Lambda's)
 * is refused, so it is never unclear which value is used. Called once per cold start, before the config is validated.
 */
export async function loadAwsEnv(opts: {
  lambda: LambdaName;
  prefix: string;
  env: RawEnv;
  getByPath: ParametersByPath;
}): Promise<Record<string, string | undefined>> {
  const fromSsm: Record<string, string> = {};
  for (const scope of LAMBDA_SCOPES[opts.lambda]) {
    const path = ssmScopePath(opts.prefix, scope);
    let token: string | undefined;
    do {
      const page = await opts.getByPath(path, token);
      for (const p of page.parameters) {
        const key = p.name.startsWith(`${path}/`) ? p.name.slice(path.length + 1) : '';
        const placement = (AWS_PLACEMENT as Readonly<Record<string, Placement>>)[key];
        if (placement?.where !== 'ssm' || placement.scope !== scope) {
          // A name under our own path is ours to report; nothing else is printed.
          throw new AwsEnvError(`unexpected SSM parameter ${key === '' ? '(outside the path)' : `${path}/${key}`}`);
        }
        if (key in fromSsm) throw new AwsEnvError(`SSM parameter ${key} is set twice`);
        fromSsm[key] = p.value;
      }
      token = page.nextToken;
    } while (token !== undefined);
  }
  for (const key of Object.keys(fromSsm)) {
    if (opts.env[key] !== undefined && opts.env[key] !== '') {
      throw new AwsEnvError(`${key} is set both in SSM and in the Lambda environment`);
    }
  }
  return { ...opts.env, ...fromSsm };
}
