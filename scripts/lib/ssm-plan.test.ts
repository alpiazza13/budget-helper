import { AWS_PLACEMENT, AWS_PROD } from '@budget-helper/adapters';
import { describe, expect, it } from 'vitest';
import { MANAGED_PATHS, diffParameters, planParameters, type PlannedParameter } from './ssm-plan.js';

// Synthetic `.env.aws` values only.
const KEY_JSON = JSON.stringify({
  type: 'service_account',
  client_email: 'sa@example.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nSentinelBody\n-----END PRIVATE KEY-----\n',
});
const awsEnv = (): Record<string, string> => ({
  NODE_ENV: 'development',
  APP_BASE_URL: 'https://d111111abcdef8.cloudfront.net',
  API_PORT: '8787',
  TZ_LOCAL: 'America/New_York',
  SELF_NAMES: 'Owner Name',
  SELF_EMAILS: 'you@example.com',
  PARTNER_NAMES: 'Partner Name',
  VENMO_DIRECT_OWNER: 'partner',
  PARTNER_TAB_LABEL: 'Partner Name spending',
  GMAIL_ACCOUNT: 'inbox@example.com',
  GMAIL_OAUTH_CLIENT_ID: 'gmail-client',
  GMAIL_OAUTH_CLIENT_SECRET: 'gmail-secret',
  GMAIL_REFRESH_TOKEN: 'refresh-token',
  GMAIL_RESOLVE_ACTION: 'label',
  INGEST_SENDERS: 'alerts@example.com',
  CALCIO_SUBJECT_REGEX: '^calcio update$',
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: './secrets/sa.json',
  BUDGET_SPREADSHEET_ID: 'SheetId_0123456789abcdef',
  TAB_SPENDING_TITLE: 'Spending',
  TAB_PARTNER_SPENDING_TITLE: 'Partner tab',
  TAB_CALCIO_TITLE: 'calcio',
  TAB_MFA_MONEY_TITLE: 'mfa money',
  MFA_MONEY_OWES_HEADERS:
    '["Partner Name owes First Last","Friend One owes First Last","Partner Name owes Friend One"]',
  CARD_ROUTES: '{"wellsfargo:1111":{"tab":"spending","method":"Card"}}',
  LOGIN_OAUTH_CLIENT_ID: 'login-client',
  LOGIN_OAUTH_CLIENT_SECRET: 'login-secret',
  SESSION_JWT_SECRET: Buffer.alloc(48, 3).toString('base64'),
  AWS_REGION: 'us-east-1',
  AWS_PROFILE: 'budget-helper',
  TABLE_PREFIX: AWS_PROD.tablePrefix,
  BLOB_STORE: 's3',
  BLOB_S3_BUCKET: 'some-bucket',
  SUGGESTER: 'anthropic',
  ANTHROPIC_API_KEY: 'sk-ant-sentinel',
  ANTHROPIC_MODEL_ID: 'claude-haiku-5-5',
  ALARM_EMAIL: 'you@example.com',
  LIVE_TESTS: '0',
});
const readKey = () => KEY_JSON;
const names = (ps: readonly PlannedParameter[]) => ps.map((p) => p.name).sort();

describe('planParameters', () => {
  it('writes every SSM-placed key the file sets, in its scope, and the key file as JSON', () => {
    const plan = planParameters(awsEnv(), readKey);
    if (!plan.ok) throw new Error(plan.problems.join('; '));
    const p = AWS_PROD.ssmPrefix;
    expect(names(plan.parameters)).toContain(`${p}/sync/ANTHROPIC_API_KEY`);
    expect(names(plan.parameters)).toContain(`${p}/api/SESSION_JWT_SECRET`);
    expect(names(plan.parameters)).toContain(`${p}/shared/CARD_ROUTES`);
    expect(plan.parameters.find((x) => x.key === 'GOOGLE_SERVICE_ACCOUNT_KEY_JSON')).toMatchObject({
      scope: 'shared',
      value: KEY_JSON,
    });
    // Nothing that isn't placed in SSM: no local-only key, no CDK-set key, no key file path.
    for (const x of plan.parameters) expect(AWS_PLACEMENT[x.key].where).toBe('ssm');
    for (const key of ['ALARM_EMAIL', 'AWS_PROFILE', 'TABLE_PREFIX', 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE', 'NODE_ENV']) {
      expect(plan.parameters.some((x) => x.key === key)).toBe(false);
    }
  });

  it('refuses a file that is not for AWS, naming keys only', () => {
    const plan = planParameters(
      {
        ...awsEnv(),
        TABLE_PREFIX: 'bh-local-prod-',
        DYNAMODB_ENDPOINT: 'http://localhost:8000',
        APP_BASE_URL: 'http://localhost:5173',
      },
      readKey,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems.join('\n')).toMatch(/TABLE_PREFIX must be bh-prod-/);
    expect(plan.problems.join('\n')).toMatch(/DYNAMODB_ENDPOINT must not be set/);
    expect(plan.problems.join('\n')).toMatch(/APP_BASE_URL must be the https address/);
  });

  it('requires APP_BASE_URL to be https://<WEB_DOMAIN> once WEB_DOMAIN is set, and never stores WEB_DOMAIN', () => {
    const domain = 'budget.example.com';
    const mismatch = planParameters({ ...awsEnv(), WEB_DOMAIN: domain }, readKey);
    expect(mismatch.ok || mismatch.problems.join('\n')).toMatch(/APP_BASE_URL must be https:\/\/<WEB_DOMAIN>/);
    const trailing = planParameters({ ...awsEnv(), WEB_DOMAIN: domain, APP_BASE_URL: `https://${domain}/` }, readKey);
    expect(trailing.ok).toBe(false);
    const ok = planParameters({ ...awsEnv(), WEB_DOMAIN: domain, APP_BASE_URL: `https://${domain}` }, readKey);
    if (!ok.ok) throw new Error(ok.problems.join('; '));
    expect(ok.parameters.some((x) => x.key === 'WEB_DOMAIN' || x.key === 'GITHUB_REPO')).toBe(false);
    // Surrounding spaces in the file don't matter (the loaders trim too).
    expect(
      planParameters({ ...awsEnv(), WEB_DOMAIN: ` ${domain} `, APP_BASE_URL: `https://${domain}` }, readKey).ok,
    ).toBe(true);
    // Without WEB_DOMAIN, the CloudFront address (any https origin) is still accepted.
    expect(planParameters(awsEnv(), readKey).ok).toBe(true);
  });

  it("validates each Lambda's view: the sync Lambda needs the AI key with SUGGESTER=anthropic", () => {
    const env = awsEnv();
    delete env.ANTHROPIC_API_KEY;
    const plan = planParameters(env, readKey);
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems).toContain('sync Lambda: ANTHROPIC_API_KEY missing (required when SUGGESTER=anthropic)');
    expect(plan.problems.some((p) => p.startsWith('api Lambda'))).toBe(false); // the API runs with the AI off
  });

  it('reports an unreadable key file by error code, and refuses the JSON key in the file', () => {
    const unreadable = planParameters(awsEnv(), () => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    expect(unreadable.ok || unreadable.problems).toContain('cannot read GOOGLE_SERVICE_ACCOUNT_KEY_FILE (ENOENT)');
    const json = planParameters({ ...awsEnv(), GOOGLE_SERVICE_ACCOUNT_KEY_JSON: KEY_JSON }, readKey);
    expect(json.ok).toBe(false);
  });

  it('never puts a value in a problem message', () => {
    const plan = planParameters(
      { ...awsEnv(), CARD_ROUTES: '{Sentinel', SESSION_JWT_SECRET: 'Sentinelshort' },
      readKey,
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems.join('\n')).not.toContain('Sentinel');
  });
});

describe('diffParameters', () => {
  it('creates, updates, leaves alone and deletes what the file no longer sets', () => {
    const planned: PlannedParameter[] = [
      { key: 'GMAIL_ACCOUNT', scope: 'shared', name: '/p/shared/GMAIL_ACCOUNT', value: 'a' },
      { key: 'TAB_CALCIO_TITLE', scope: 'shared', name: '/p/shared/TAB_CALCIO_TITLE', value: 'new' },
      { key: 'CARD_ROUTES', scope: 'shared', name: '/p/shared/CARD_ROUTES', value: 'same' },
    ];
    const stored = new Map([
      ['/p/shared/TAB_CALCIO_TITLE', 'old'],
      ['/p/shared/CARD_ROUTES', 'same'],
      ['/p/api/PARTNER_TAB_LABEL', 'gone'],
    ]);
    expect(diffParameters(planned, stored, ['/p/shared', '/p/api', '/p/sync'])).toEqual([
      { name: '/p/api/PARTNER_TAB_LABEL', action: 'delete' },
      { name: '/p/shared/CARD_ROUTES', action: 'unchanged' },
      { name: '/p/shared/GMAIL_ACCOUNT', action: 'create' },
      { name: '/p/shared/TAB_CALCIO_TITLE', action: 'update' },
    ]);
  });

  it('never deletes anything outside the managed scope paths', () => {
    const stored = new Map([
      ['/p/ci/DEPLOY_ROLE', 'x'], // another path under the prefix
      ['/p/shared/nested/KEY', 'x'], // below a scope path, not directly under it
      ['/p/shared-x/KEY', 'x'], // a look-alike path
      ['/p/shared/OLD_KEY', 'x'],
    ]);
    expect(diffParameters([], stored, ['/p/shared', '/p/api', '/p/sync'])).toEqual([
      { name: '/p/shared/OLD_KEY', action: 'delete' },
    ]);
  });

  it('manages exactly the three scope paths of the AWS prefix', () => {
    expect([...MANAGED_PATHS].sort()).toEqual(['api', 'shared', 'sync'].map((s) => `${AWS_PROD.ssmPrefix}/${s}`));
  });
});
