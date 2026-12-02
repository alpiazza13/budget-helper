import { describe, expect, it } from 'vitest';
import {
  AWS_PLACEMENT,
  AwsEnvError,
  LAMBDA_CONFIG_KEYS,
  LAMBDA_ENV_OVERRIDES,
  LAMBDA_SCOPES,
  NEVER_IN_LAMBDA_ENV,
  loadAwsEnv,
  ssmParameterName,
  type ParametersByPath,
} from './aws-env.js';
import { CONFIG_KEYS, type ConfigKey } from './config.js';

const PREFIX = '/budget-helper/test';

/** A fake SSM: parameters by full name, served `pageSize` at a time, recording the paths read. */
function fakeSsm(params: Record<string, string>, pageSize = 2) {
  const paths: string[] = [];
  const getByPath: ParametersByPath = (path, nextToken) => {
    paths.push(path);
    const all = Object.entries(params)
      .filter(([name]) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'))
      .map(([name, value]) => ({ name, value }));
    const start = nextToken === undefined ? 0 : Number(nextToken);
    const page = all.slice(start, start + pageSize);
    const next = start + pageSize < all.length ? String(start + pageSize) : undefined;
    return Promise.resolve({ parameters: page, ...(next !== undefined && { nextToken: next }) });
  };
  return { getByPath, paths };
}

const name = (scope: 'shared' | 'api' | 'sync', key: ConfigKey) => ssmParameterName(PREFIX, scope, key);

describe('AWS_PLACEMENT', () => {
  it('places every config key', () => {
    expect(Object.keys(AWS_PLACEMENT).sort()).toEqual([...CONFIG_KEYS].sort());
  });

  it('never puts a secret or private key in a Lambda environment variable (it would be in the template)', () => {
    for (const key of NEVER_IN_LAMBDA_ENV) expect(AWS_PLACEMENT[key].where, key).not.toBe('lambda');
  });

  it.each(Object.entries(LAMBDA_SCOPES))('gives the %s Lambda every key its config reads', (lambda, scopes) => {
    for (const key of LAMBDA_CONFIG_KEYS[lambda as keyof typeof LAMBDA_SCOPES]) {
      const p = AWS_PLACEMENT[key];
      const name = lambda as keyof typeof LAMBDA_SCOPES;
      const reachable =
        p.where === 'lambda' ||
        (p.where === 'ssm' && (scopes as readonly string[]).includes(p.scope)) ||
        key in LAMBDA_ENV_OVERRIDES[name];
      // Keys a Lambda's config lists but doesn't need there: optional local ones, the runtime's AWS_REGION, and the
      // AI settings, required only with SUGGESTER=anthropic (the API Lambda has `off`).
      const notNeeded = [
        'AWS_PROFILE',
        'DYNAMODB_ENDPOINT',
        'BLOB_FS_DIR',
        'GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
        'AWS_REGION',
        ...(name === 'api' ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL_ID'] : []),
      ];
      expect(reachable || notNeeded.includes(key), `${lambda}: ${key}`).toBe(true);
    }
  });

  it('keeps the AI key away from the API Lambda, and the sign-in secrets away from the sync Lambda', () => {
    expect(AWS_PLACEMENT.ANTHROPIC_API_KEY).toEqual({ where: 'ssm', scope: 'sync' });
    expect(LAMBDA_SCOPES.api).not.toContain('sync');
    for (const key of ['SESSION_JWT_SECRET', 'LOGIN_OAUTH_CLIENT_SECRET'] as const) {
      expect(AWS_PLACEMENT[key]).toEqual({ where: 'ssm', scope: 'api' });
    }
    expect(LAMBDA_SCOPES.sync).not.toContain('api');
  });
});

describe('loadAwsEnv', () => {
  it("reads only the Lambda's own scopes, across pages, and merges them with its environment", async () => {
    const ssm = fakeSsm({
      [name('shared', 'GMAIL_ACCOUNT')]: 'inbox@example.com',
      [name('shared', 'TAB_CALCIO_TITLE')]: 'calcio',
      [name('shared', 'CARD_ROUTES')]: '{}',
      [name('sync', 'ANTHROPIC_API_KEY')]: 'sk-sentinel',
      [name('api', 'SESSION_JWT_SECRET')]: 'jwt-sentinel',
    });
    const env = await loadAwsEnv({ lambda: 'sync', prefix: PREFIX, env: { TABLE_PREFIX: 'bh-t-' }, ...ssm });
    expect(env).toEqual({
      TABLE_PREFIX: 'bh-t-',
      GMAIL_ACCOUNT: 'inbox@example.com',
      TAB_CALCIO_TITLE: 'calcio',
      CARD_ROUTES: '{}',
      ANTHROPIC_API_KEY: 'sk-sentinel',
    });
    // AWS's documented path form, no trailing slash (also the IAM resource the role is granted).
    expect(ssm.paths).toEqual([`${PREFIX}/shared`, `${PREFIX}/shared`, `${PREFIX}/sync`]);
  });

  it('refuses a key set both in SSM and in the environment, naming the key only', async () => {
    const ssm = fakeSsm({ [name('shared', 'GMAIL_ACCOUNT')]: 'Sentinel@example.com' });
    const p = loadAwsEnv({ lambda: 'api', prefix: PREFIX, env: { GMAIL_ACCOUNT: 'Other@example.com' }, ...ssm });
    await expect(p).rejects.toThrow(AwsEnvError);
    await expect(p).rejects.toThrow('GMAIL_ACCOUNT is set both in SSM and in the Lambda environment');
    await expect(p).rejects.not.toThrow(/Sentinel|Other/);
  });

  it("refuses an unknown parameter, or one placed in another scope (the AI key under the API's path)", async () => {
    for (const params of [{ [`${PREFIX}/api/SOMETHING_ELSE`]: 'x' }, { [name('api', 'ANTHROPIC_API_KEY')]: 'x' }]) {
      await expect(loadAwsEnv({ lambda: 'api', prefix: PREFIX, env: {}, ...fakeSsm(params) })).rejects.toThrow(
        /unexpected SSM parameter/,
      );
    }
  });

  it('refuses a malformed prefix', async () => {
    await expect(loadAwsEnv({ lambda: 'api', prefix: 'budget-helper/', env: {}, ...fakeSsm({}) })).rejects.toThrow(
      'invalid SSM prefix',
    );
  });
});
