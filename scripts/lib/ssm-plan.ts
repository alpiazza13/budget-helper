/**
 * What `pnpm ssm:put` writes (Stage 9a, ADR-0029): pure planning, no AWS. From `.env.aws` (and the service-account key
 * file it names) to the SSM parameters each scope needs, checked first exactly as each Lambda will load them: the
 * parameters of its scopes plus the values CDK sets (placeholders for the bucket and function name), through the same
 * config loaders. Reports name keys only, never values.
 */
import {
  AWS_PLACEMENT,
  AWS_PROD,
  ConfigError,
  LAMBDA_ENV_OVERRIDES,
  LAMBDA_FIXED_ENV,
  LAMBDA_SCOPES,
  loadApiConfig,
  loadSyncConfig,
  ssmParameterName,
  ssmScopePath,
  type ConfigKey,
  type LambdaName,
  type SsmScope,
} from '@budget-helper/adapters';

/** SSM standard parameters hold at most 4 KB. */
export const MAX_PARAMETER_BYTES = 4096;

export interface PlannedParameter {
  key: ConfigKey;
  scope: SsmScope;
  name: string;
  value: string;
}

export type Plan = { ok: true; parameters: PlannedParameter[] } | { ok: false; problems: string[] };

/** What CDK sets in each Lambda's environment (`infra/src/app-stack.ts`); bucket and function name are placeholders. */
function cdkEnv(lambda: LambdaName): Record<string, string> {
  return {
    TABLE_PREFIX: AWS_PROD.tablePrefix,
    BLOB_STORE: 's3',
    BLOB_S3_BUCKET: 'placeholder-bucket',
    AWS_REGION: AWS_PROD.region,
    ...(lambda === 'api' && { SYNC_FUNCTION_NAME: 'placeholder-function' }),
    ...LAMBDA_ENV_OVERRIDES[lambda],
    ...LAMBDA_FIXED_ENV[lambda],
  };
}

/** The SSM paths `ssm:put` manages: one per scope, read like the Lambdas read them (not recursively). */
export const MANAGED_PATHS: readonly string[] = [...new Set(Object.values(LAMBDA_SCOPES).flat())].map((scope) =>
  ssmScopePath(AWS_PROD.ssmPrefix, scope),
);

/** Whether `name` sits directly under one of `paths`; anything else under the prefix is never touched. */
export function isManagedName(name: string, paths: readonly string[] = MANAGED_PATHS): boolean {
  return paths.some((p) => name.startsWith(`${p}/`) && !name.slice(p.length + 1).includes('/'));
}

/**
 * Plan the parameters from the env file's values. `readKeyFile` returns the text of `GOOGLE_SERVICE_ACCOUNT_KEY_FILE`
 * (resolved by the caller), which is stored as `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`.
 */
export function planParameters(
  env: Readonly<Record<string, string | undefined>>,
  readKeyFile: (path: string) => string,
): Plan {
  const problems: string[] = [];
  const set = (k: string) => env[k] !== undefined && env[k].trim() !== '';

  if (env.TABLE_PREFIX !== AWS_PROD.tablePrefix) {
    problems.push(`TABLE_PREFIX must be ${AWS_PROD.tablePrefix} (this file isn't for AWS)`);
  }
  if (set('DYNAMODB_ENDPOINT')) problems.push('DYNAMODB_ENDPOINT must not be set (this file is for AWS)');
  if (!set('APP_BASE_URL') || !env.APP_BASE_URL?.startsWith('https://')) {
    problems.push('APP_BASE_URL must be the https address of the app (the AppUrl output of `pnpm cdk deploy`)');
  } else if (set('WEB_DOMAIN') && env.APP_BASE_URL?.trim() !== `https://${env.WEB_DOMAIN?.trim() ?? ''}`) {
    // Sign-in sends Google to <APP_BASE_URL>/api/auth/google/callback, and CloudFront redirects every other host to
    // WEB_DOMAIN, so the two must name the same host (DEPLOY "Custom domain").
    problems.push('APP_BASE_URL must be https://<WEB_DOMAIN> once WEB_DOMAIN is set (no path, no trailing slash)');
  }

  const values: Partial<Record<ConfigKey, string>> = {};
  for (const [key, placement] of Object.entries(AWS_PLACEMENT) as [ConfigKey, (typeof AWS_PLACEMENT)[ConfigKey]][]) {
    const value = env[key];
    if (placement.where === 'ssm' && value !== undefined && value.trim() !== '') values[key] = value;
  }
  if (set('GOOGLE_SERVICE_ACCOUNT_KEY_JSON')) {
    problems.push('set GOOGLE_SERVICE_ACCOUNT_KEY_FILE in the env file, not the JSON (ssm:put reads the file)');
  } else if (set('GOOGLE_SERVICE_ACCOUNT_KEY_FILE')) {
    try {
      values.GOOGLE_SERVICE_ACCOUNT_KEY_JSON = readKeyFile(env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE ?? '');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'read error';
      problems.push(`cannot read GOOGLE_SERVICE_ACCOUNT_KEY_FILE (${code})`);
    }
  }

  const parameters: PlannedParameter[] = [];
  for (const [key, value] of Object.entries(values) as [ConfigKey, string][]) {
    const placement = AWS_PLACEMENT[key];
    if (placement.where !== 'ssm') continue;
    if (Buffer.byteLength(value, 'utf8') > MAX_PARAMETER_BYTES) problems.push(`${key} is over 4 KB`);
    parameters.push({
      key,
      scope: placement.scope,
      name: ssmParameterName(AWS_PROD.ssmPrefix, placement.scope, key),
      value,
    });
  }

  // Check each Lambda's view, as `loadLambdaEnv` + its config loader will see it at cold start.
  for (const lambda of Object.keys(LAMBDA_SCOPES) as LambdaName[]) {
    const scopes: readonly SsmScope[] = LAMBDA_SCOPES[lambda];
    const view: Record<string, string> = { ...cdkEnv(lambda) };
    for (const p of parameters) if (scopes.includes(p.scope)) view[p.key] = p.value;
    try {
      if (lambda === 'api') loadApiConfig(view);
      else loadSyncConfig(view);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      for (const s of e.statuses) {
        if (s.status === 'missing' || s.status === 'invalid') {
          problems.push(`${lambda} Lambda: ${s.key} ${s.status}${'reason' in s && s.reason ? ` (${s.reason})` : ''}`);
        }
      }
    }
  }

  return problems.length > 0 ? { ok: false, problems: [...new Set(problems)] } : { ok: true, parameters };
}

export type Change = { name: string; action: 'create' | 'update' | 'unchanged' | 'delete' };

/**
 * Compare the plan with what is stored (names → values). Parameters directly under a managed scope path that the file
 * no longer sets (e.g. an optional label removed) are deleted, so what the Lambdas read matches the file; anything
 * else (a hand-made parameter, a future `ci/` path) is never deleted, since a deleted SecureString can't be recovered
 * (review). Values are compared, never returned.
 */
export function diffParameters(
  planned: readonly PlannedParameter[],
  stored: ReadonlyMap<string, string>,
  managedPaths: readonly string[] = MANAGED_PATHS,
): Change[] {
  const changes: Change[] = planned.map((p) => {
    const current = stored.get(p.name);
    return { name: p.name, action: current === undefined ? 'create' : current === p.value ? 'unchanged' : 'update' };
  });
  const plannedNames = new Set(planned.map((p) => p.name));
  for (const name of stored.keys()) {
    if (!plannedNames.has(name) && isManagedName(name, managedPaths)) changes.push({ name, action: 'delete' });
  }
  return changes.sort((a, b) => a.name.localeCompare(b.name));
}
