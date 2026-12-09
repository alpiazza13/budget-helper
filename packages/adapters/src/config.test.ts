import { testing } from '@budget-helper/app-services';
import { describe, expect, it } from 'vitest';
import {
  API_CONFIG_KEYS,
  CONFIG_KEYS,
  ConfigError,
  DATA_CONFIG_KEYS,
  GMAIL_CONFIG_KEYS,
  PRIVATE_KEYS,
  SECRET_KEYS,
  SHEETS_CONFIG_KEYS,
  SYNC_CONFIG_KEYS,
  checkConfig,
  formatStatus,
  isConfigOk,
  loadApiConfig,
  loadConfig,
  loadDataConfig,
  loadGmailConfig,
  loadSheetsConfig,
  loadSyncConfig,
  type RawEnv,
} from './config.js';

// Entirely synthetic values. Sentinel strings let us assert that nothing from the input leaks into reports.
const validEnv = (): Record<string, string> => ({
  NODE_ENV: 'test',
  APP_BASE_URL: 'http://localhost:5173',
  API_PORT: '8787',
  TZ_LOCAL: 'America/New_York',
  SELF_NAMES: 'Sentinelself Owner',
  SELF_EMAILS: 'owner-sentinel@example.com',
  PARTNER_NAMES: 'Sentinelpartner',
  VENMO_DIRECT_OWNER: 'partner',
  GMAIL_ACCOUNT: 'inbox-sentinel@example.com',
  GMAIL_OAUTH_CLIENT_ID: 'gmail-client-sentinel',
  GMAIL_OAUTH_CLIENT_SECRET: 'gmail-secret-sentinel',
  GMAIL_REFRESH_TOKEN: 'refresh-token-sentinel',
  GMAIL_RESOLVE_ACTION: 'none',
  INGEST_SENDERS: 'alerts@example.com,venmo@example.com',
  CALCIO_SUBJECT_REGEX: '^\\s*calcio update\\s*$',
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: './secrets/sa.json',
  BUDGET_SPREADSHEET_ID: 'SheetIdSentinel_0123456789abcdef',
  TAB_SPENDING_TITLE: 'Spending',
  TAB_PARTNER_SPENDING_TITLE: 'PartnerTabSentinel',
  TAB_CALCIO_TITLE: 'calcio',
  TAB_MFA_MONEY_TITLE: 'mfa money',
  MFA_MONEY_OWES_HEADERS: JSON.stringify(testing.TEST_MFA_OWES_HEADERS),
  CARD_ROUTES: JSON.stringify({
    'wellsfargo:1111': { tab: 'spending', method: 'Card A' },
    'bofa:*': { tab: 'partner_spending', method: 'Card B' },
  }),
  LOGIN_OAUTH_CLIENT_ID: 'login-client-sentinel',
  LOGIN_OAUTH_CLIENT_SECRET: 'login-secret-sentinel',
  SESSION_JWT_SECRET: Buffer.alloc(48, 7).toString('base64'),
  AWS_REGION: 'us-east-1',
  AWS_PROFILE: 'budget-helper',
  DYNAMODB_ENDPOINT: 'http://localhost:8000',
  TABLE_PREFIX: 'bh-test-',
  BLOB_STORE: 'fs',
  BLOB_FS_DIR: './.data/blobs',
  BLOB_S3_BUCKET: '',
  SUGGESTER: 'anthropic',
  ANTHROPIC_API_KEY: 'sk-ant-sentinel-key',
  ANTHROPIC_MODEL_ID: 'model-sentinel',
  LIVE_TESTS: '0',
});

const statusOf = (env: RawEnv, key: string) => checkConfig(env).find((s) => s.key === key);

describe('config', () => {
  it('accepts a complete synthetic env and parses typed values', () => {
    const config = loadConfig(validEnv());
    expect(config.API_PORT).toBe(8787);
    expect(config.GMAIL_RESOLVE_ACTION).toBe('none');
    expect(config.LIVE_TESTS).toBe(false);
    expect(config.INGEST_SENDERS).toEqual(['alerts@example.com', 'venmo@example.com']);
    expect(config.CARD_ROUTES['bofa:*']?.tab).toBe('partner_spending');
    expect(config.CALCIO_SUBJECT_REGEX.test('  Calcio Update ')).toBe(true);
    expect(config.BLOB_S3_BUCKET).toBeUndefined();
    expect(isConfigOk(checkConfig(validEnv()))).toBe(true);
  });

  it('covers every key in .env.example', async () => {
    const { readFile } = await import('node:fs/promises');
    const example = await readFile(new URL('../../../.env.example', import.meta.url), 'utf8');
    const exampleKeys = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
    expect([...CONFIG_KEYS].sort()).toEqual([...exampleKeys].sort());
  });

  it('reports missing required keys, treating blank values as missing', () => {
    const env: Record<string, string> = { ...validEnv(), GMAIL_REFRESH_TOKEN: '' };
    delete env.PARTNER_NAMES;
    expect(statusOf(env, 'GMAIL_REFRESH_TOKEN')).toEqual({ key: 'GMAIL_REFRESH_TOKEN', status: 'missing' });
    expect(statusOf(env, 'PARTNER_NAMES')?.status).toBe('missing');
    expect(isConfigOk(checkConfig(env))).toBe(false);
  });

  it('reports optional keys as unset', () => {
    const env: Record<string, string> = { ...validEnv() };
    delete env.DYNAMODB_ENDPOINT;
    expect(statusOf(env, 'DYNAMODB_ENDPOINT')).toEqual({ key: 'DYNAMODB_ENDPOINT', status: 'unset', note: 'optional' });
    expect(isConfigOk(checkConfig(env))).toBe(true);
  });

  it('applies conditional requirements', () => {
    const s3 = { ...validEnv(), BLOB_STORE: 's3' };
    expect(statusOf(s3, 'BLOB_S3_BUCKET')).toEqual({
      key: 'BLOB_S3_BUCKET',
      status: 'missing',
      reason: 'required when BLOB_STORE=s3',
    });
    // Reported even when unrelated keys are missing (zod skips object refinements in that case).
    const partial = { ...validEnv(), ANTHROPIC_API_KEY: '', GMAIL_REFRESH_TOKEN: '' };
    expect(statusOf(partial, 'ANTHROPIC_API_KEY')).toEqual({
      key: 'ANTHROPIC_API_KEY',
      status: 'missing',
      reason: 'required when SUGGESTER=anthropic',
    });
    const fake = { ...validEnv(), SUGGESTER: 'fake', ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL_ID: '' };
    expect(isConfigOk(checkConfig(fake))).toBe(true);
  });

  describe('service-account key: the file locally, the JSON on AWS (Stage 9a)', () => {
    const json = JSON.stringify({
      type: 'service_account',
      client_email: 'sa-sentinel@example.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nSentinelKeyBody\n-----END PRIVATE KEY-----\n',
    });
    const withJson = () => {
      const env: Record<string, string> = { ...validEnv(), GOOGLE_SERVICE_ACCOUNT_KEY_JSON: json };
      delete env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;
      return env;
    };

    it('accepts the JSON instead of the file, in every loader that reads Sheets', () => {
      expect(loadConfig(withJson()).GOOGLE_SERVICE_ACCOUNT_KEY_JSON).toBe(json);
      expect(loadSheetsConfig(withJson()).GOOGLE_SERVICE_ACCOUNT_KEY_FILE).toBeUndefined();
      expect(loadApiConfig(withJson()).GOOGLE_SERVICE_ACCOUNT_KEY_JSON).toBe(json);
    });

    it('requires one of them', () => {
      const env = withJson();
      delete env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON;
      expect(statusOf(env, 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE')).toEqual({
        key: 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
        status: 'missing',
        reason: 'required unless GOOGLE_SERVICE_ACCOUNT_KEY_JSON is set (AWS)',
      });
      expect(() => loadSheetsConfig(env)).toThrow(ConfigError);
    });

    it('refuses both, so it is never unclear which key is used', () => {
      const both = { ...validEnv(), GOOGLE_SERVICE_ACCOUNT_KEY_JSON: json };
      expect(statusOf(both, 'GOOGLE_SERVICE_ACCOUNT_KEY_JSON')?.status).toBe('invalid');
      expect(() => loadConfig(both)).toThrow(/set only one of/);
      expect(() => loadSyncConfig(both)).toThrow(/set only one of/);
    });

    it('refuses a value that is not a service-account key, without echoing it', () => {
      const env = { ...withJson(), GOOGLE_SERVICE_ACCOUNT_KEY_JSON: '{"type":"Sentinel"}' };
      let err: Error | undefined;
      try {
        loadConfig(env);
      } catch (e) {
        err = e as Error;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect(err?.message).toContain('GOOGLE_SERVICE_ACCOUNT_KEY_JSON');
      expect(err?.message).not.toContain('Sentinel');
    });

    it('is a secret (a gitleaks rule), and ALARM_EMAIL is private', () => {
      expect(SECRET_KEYS).toContain('GOOGLE_SERVICE_ACCOUNT_KEY_JSON');
      expect(PRIVATE_KEYS).toContain('ALARM_EMAIL');
      expect(statusOf({ ...validEnv(), ALARM_EMAIL: 'not-an-address' }, 'ALARM_EMAIL')?.status).toBe('invalid');
    });

    it('takes WEB_DOMAIN as a bare lowercase hostname (private) and GITHUB_REPO as owner/repo or owner@id/repo@id', () => {
      expect(PRIVATE_KEYS).toContain('WEB_DOMAIN');
      expect(statusOf({ ...validEnv(), WEB_DOMAIN: 'budget.example.com' }, 'WEB_DOMAIN')?.status).toBe('set');
      for (const bad of ['https://budget.example.com', 'budget.example.com/', 'Budget.Example.com', 'localhost']) {
        expect(statusOf({ ...validEnv(), WEB_DOMAIN: bad }, 'WEB_DOMAIN')?.status).toBe('invalid');
      }
      expect(statusOf({ ...validEnv(), GITHUB_REPO: 'someone/budget-helper' }, 'GITHUB_REPO')?.status).toBe('set');
      expect(statusOf({ ...validEnv(), GITHUB_REPO: 'budget-helper' }, 'GITHUB_REPO')?.status).toBe('invalid');
      // GitHub's immutable OIDC subject: both ids, or neither.
      const immutable = 'someone@111/budget-helper@222';
      expect(statusOf({ ...validEnv(), GITHUB_REPO: immutable }, 'GITHUB_REPO')?.status).toBe('set');
      for (const bad of ['someone@111/budget-helper', 'someone/budget-helper@222', 'someone@x/budget-helper@222']) {
        expect(statusOf({ ...validEnv(), GITHUB_REPO: bad }, 'GITHUB_REPO')?.status).toBe('invalid');
      }
    });
  });

  it('refuses the former SUGGESTER=bedrock, and reports leftover BEDROCK_* lines as unknown (ADR-0027)', () => {
    const old = { ...validEnv(), SUGGESTER: 'bedrock' };
    expect(statusOf(old, 'SUGGESTER')).toEqual({
      key: 'SUGGESTER',
      status: 'invalid',
      reason: 'expected one of "anthropic", "off", "fake"',
    });
    const leftover = { ...validEnv(), BEDROCK_REGION: 'us-east-1', BEDROCK_MODEL_ID: 'x', BEDROCK_AWS_PROFILE: 'p' };
    const statuses = checkConfig(leftover, Object.keys(leftover));
    expect(statuses.filter((s) => s.key.startsWith('BEDROCK_'))).toEqual([
      { key: 'BEDROCK_REGION', status: 'unknown' },
      { key: 'BEDROCK_MODEL_ID', status: 'unknown' },
      { key: 'BEDROCK_AWS_PROFILE', status: 'unknown' },
    ]);
    expect(isConfigOk(statuses)).toBe(true);
  });

  it('treats the Anthropic API key as a secret (a gitleaks rule is generated for it)', () => {
    expect(SECRET_KEYS).toContain('ANTHROPIC_API_KEY');
  });

  it.each([
    ['API_PORT', 'not-a-port'],
    ['VENMO_DIRECT_OWNER', 'somebody'],
    ['SELF_EMAILS', 'not-an-email'],
    ['GMAIL_RESOLVE_ACTION', 'true'],
    ['GMAIL_RESOLVE_ACTION', 'delete'],
    ['TZ_LOCAL', 'Europe/Rome'],
    ['CARD_ROUTES', '{not json'],
    ['CARD_ROUTES', JSON.stringify({ 'wellsfargo:12': { tab: 'spending', method: 'X' } })],
    ['CARD_ROUTES', JSON.stringify({ 'wellsfargo:1234': { tab: 'calcio', method: 'X' } })],
    ['SESSION_JWT_SECRET', 'c2hvcnQ='],
    ['CALCIO_SUBJECT_REGEX', '(unclosed'],
    ['BUDGET_SPREADSHEET_ID', 'short'],
  ])('flags %s=%s as invalid', (key, value) => {
    expect(statusOf({ ...validEnv(), [key]: value }, key)?.status).toBe('invalid');
  });

  it('never lists malformed keys (they can contain values)', () => {
    const statuses = checkConfig(validEnv(), ['PARTNER_NAMES Sentinel Q', 'Sentinel Quux', 'EXTRA_KEY']);
    expect(statuses.filter((s) => s.status === 'unknown').map((s) => s.key)).toEqual(['EXTRA_KEY']);
  });

  it('lists unknown keys only from the provided key set', () => {
    const statuses = checkConfig({ ...validEnv(), TYPO_KEY: 'x' }, ['TYPO_KEY', 'NODE_ENV']);
    expect(statuses.filter((s) => s.status === 'unknown').map((s) => s.key)).toEqual(['TYPO_KEY']);
  });

  it.each(['none', 'label', 'trash'])('accepts GMAIL_RESOLVE_ACTION=%s', (action) => {
    expect(loadConfig({ ...validEnv(), GMAIL_RESOLVE_ACTION: action }).GMAIL_RESOLVE_ACTION).toBe(action);
  });

  it('requires GMAIL_RESOLVE_ACTION (no default)', () => {
    const env: Record<string, string> = { ...validEnv() };
    delete env.GMAIL_RESOLVE_ACTION;
    expect(statusOf(env, 'GMAIL_RESOLVE_ACTION')?.status).toBe('missing');
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadSyncConfig(env)).toThrow(ConfigError);
  });

  it('refuses a leftover GMAIL_TRASH_ENABLED, naming its replacement, even next to the new key', () => {
    const env = { ...validEnv(), GMAIL_TRASH_ENABLED: 'false' };
    const status = checkConfig(env, ['GMAIL_TRASH_ENABLED']).filter((s) => s.key === 'GMAIL_TRASH_ENABLED');
    expect(status).toEqual([
      {
        key: 'GMAIL_TRASH_ENABLED',
        status: 'invalid',
        reason: 'replaced by GMAIL_RESOLVE_ACTION: remove this line and set GMAIL_RESOLVE_ACTION=none|label|trash',
      },
    ]);
    expect(isConfigOk(checkConfig(env))).toBe(false);
    for (const load of [loadConfig, loadSyncConfig, loadApiConfig, loadGmailConfig]) {
      expect(() => load(env)).toThrow(/GMAIL_TRASH_ENABLED: invalid \(replaced by GMAIL_RESOLVE_ACTION/);
    }
    // Loaders that don't touch Gmail (db:*, migrate) still work, so the owner can migrate before fixing .env.
    expect(loadDataConfig(env).TABLE_PREFIX).toBeDefined();
    expect(loadSheetsConfig(env).TAB_CALCIO_TITLE).toBe('calcio');
  });

  it('accepts a leftover removed key (AUTO_TRASH_IGNORED, Stage 7b) in every loader and drops it', () => {
    const env = { ...validEnv(), AUTO_TRASH_IGNORED: 'true' };
    expect(checkConfig(env, ['AUTO_TRASH_IGNORED']).find((s) => s.key === 'AUTO_TRASH_IGNORED')?.status).toBe(
      'unknown',
    );
    expect(loadConfig(env)).not.toHaveProperty('AUTO_TRASH_IGNORED');
    expect(loadSyncConfig(env)).not.toHaveProperty('AUTO_TRASH_IGNORED');
    expect(loadApiConfig(env)).not.toHaveProperty('AUTO_TRASH_IGNORED');
  });

  it('never includes input values in reports or errors', () => {
    // Make every value invalid-ish with a unique sentinel, plus the valid sentinels above.
    const env: Record<string, string> = { ...validEnv() };
    const bad: Record<string, string> = {};
    for (const key of CONFIG_KEYS) bad[key] = `leak-${key.toLowerCase()}-0042`;
    const probeLast4 = [9, 8, 7, 6].join(''); // built at runtime: no 4-digit literal that could match a real card
    bad.CARD_ROUTES = `{"wellsfargo:${probeLast4}": oops leak-card}`;
    const reports = [checkConfig(env), checkConfig(bad)].flat().map((s) => `${s.key} ${formatStatus(s)}`);
    let error = '';
    try {
      loadConfig(bad);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      error = (e as Error).message;
    }
    const output = [...reports, error].join('\n');
    for (const value of [...Object.values(env), ...Object.values(bad)]) {
      // Enum values the report names as allowed options (e.g. `none` in "none|label|trash") aren't leaked input.
      if (
        value.length < 4 ||
        ['test', 'false', 'fs', 'anthropic', 'partner', 'none', 'America/New_York'].includes(value)
      )
        continue;
      expect(output).not.toContain(value);
    }
    expect(output).not.toContain('leak');
    expect(output).not.toContain(probeLast4);
  });
});

describe('loadDataConfig', () => {
  const dataOnly = (): Record<string, string> =>
    Object.fromEntries(Object.entries(validEnv()).filter(([k]) => (DATA_CONFIG_KEYS as readonly string[]).includes(k)));

  it('needs only the data keys', () => {
    expect(() => loadConfig(dataOnly())).toThrow(ConfigError);
    const c = loadDataConfig(dataOnly());
    expect(c.TABLE_PREFIX).toBe('bh-test-');
    expect(c.DYNAMODB_ENDPOINT).toBe('http://localhost:8000');
  });

  it('applies the blob-store conditional and reports only data keys, without values', () => {
    const env = { ...dataOnly(), BLOB_STORE: 's3', TABLE_PREFIX: 'bad prefix sentinel' };
    let err: unknown;
    try {
      loadDataConfig(env);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const message = (err as ConfigError).message;
    expect(message).toContain('BLOB_S3_BUCKET');
    expect(message).toContain('TABLE_PREFIX');
    expect(message).not.toContain('GMAIL_ACCOUNT');
    expect(message).not.toContain('sentinel');
  });
});

describe('loadGmailConfig / loadSheetsConfig', () => {
  const only = (keys: readonly string[]): Record<string, string> =>
    Object.fromEntries(Object.entries(validEnv()).filter(([k]) => keys.includes(k)));

  it('need only their own keys', () => {
    const gmail = loadGmailConfig(only(GMAIL_CONFIG_KEYS));
    expect(gmail.GMAIL_RESOLVE_ACTION).toBe('none');
    const sheets = loadSheetsConfig(only(SHEETS_CONFIG_KEYS));
    expect(sheets.TAB_CALCIO_TITLE).toBe('calcio');
  });

  it('report only their own keys, without values', () => {
    let err: unknown;
    try {
      loadSheetsConfig({ ...only(SHEETS_CONFIG_KEYS), BUDGET_SPREADSHEET_ID: 'short sentinel' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const message = (err as ConfigError).message;
    expect(message).toContain('BUDGET_SPREADSHEET_ID');
    expect(message).not.toContain('GMAIL_ACCOUNT');
    expect(message).not.toContain('sentinel');
  });

  it('loadSyncConfig works without the login keys, and needs the Anthropic keys only with SUGGESTER=anthropic', () => {
    const sync = loadSyncConfig(only(SYNC_CONFIG_KEYS));
    expect(SYNC_CONFIG_KEYS).not.toContain('LOGIN_OAUTH_CLIENT_ID');
    expect(sync.CARD_ROUTES).toBeTypeOf('object');
    expect(sync.CALCIO_SUBJECT_REGEX).toBeInstanceOf(RegExp);
    expect(sync.SUGGESTER).toBe('anthropic');
    expect(sync.ANTHROPIC_MODEL_ID).toBeTypeOf('string');

    const fake = { ...only(SYNC_CONFIG_KEYS), SUGGESTER: 'fake', ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL_ID: '' };
    expect(loadSyncConfig(fake).SUGGESTER).toBe('fake');
    // AI off in production: no Anthropic keys needed either.
    expect(loadSyncConfig({ ...fake, SUGGESTER: 'off' }).SUGGESTER).toBe('off');
    expect(() => loadSyncConfig({ ...only(SYNC_CONFIG_KEYS), ANTHROPIC_API_KEY: '' })).toThrow(/ANTHROPIC_API_KEY/);
  });

  it('loadApiConfig needs the sync, runtime and login keys (not LIVE_TESTS), and reports only those, without values', () => {
    const api = loadApiConfig(only(API_CONFIG_KEYS));
    for (const key of SYNC_CONFIG_KEYS) expect(API_CONFIG_KEYS).toContain(key);
    expect(API_CONFIG_KEYS).not.toContain('LIVE_TESTS');
    expect(api.SYNC_FUNCTION_NAME).toBeUndefined();
    expect(api.API_PORT).toBe(8787);
    expect(api.LOGIN_OAUTH_CLIENT_ID).toBe('login-client-sentinel');

    let err: unknown;
    try {
      loadApiConfig({ ...only(API_CONFIG_KEYS), LOGIN_OAUTH_CLIENT_SECRET: '', SESSION_JWT_SECRET: 'short-sentinel' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const message = (err as ConfigError).message;
    expect(message).toContain('LOGIN_OAUTH_CLIENT_SECRET');
    expect(message).toContain('SESSION_JWT_SECRET');
    expect(message).not.toContain('LIVE_TESTS');
    expect(message).not.toContain('sentinel');
  });
});

describe.each(['PARTNER_REVIEW_LABEL', 'PARTNER_TAB_LABEL', 'APP_NAME'] as const)('%s', (key) => {
  const api = (label: string | undefined) => loadApiConfig({ ...validEnv(), [key]: label });
  const refusal = (label: string) => {
    try {
      api(label);
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it('is optional (unset or blank means the default) and is trimmed', () => {
    expect(api(undefined)[key]).toBeUndefined();
    expect(api('')[key]).toBeUndefined();
    expect(statusOf({ ...validEnv(), [key]: '' }, key)?.status).toBe('unset');
    expect(api('  Sentinelpartner label  ')[key]).toBe('Sentinelpartner label');
    expect(api('x'.repeat(40))[key]).toHaveLength(40);
  });

  it('refuses a label over 40 characters or with a line break, without echoing it', () => {
    for (const bad of [`Sentinel${'x'.repeat(40)}`, 'Sentinel\npartner', 'Sentinel\rpartner']) {
      const err = refusal(bad);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain(key);
      expect((err as ConfigError).message).not.toContain('Sentinel');
    }
  });

  it('is an API key and private (turned into a gitleaks rule)', () => {
    expect(API_CONFIG_KEYS).toContain(key);
    expect(SYNC_CONFIG_KEYS).not.toContain(key);
    expect(PRIVATE_KEYS).toContain(key);
  });
});

describe('MFA_MONEY_OWES_HEADERS (issue #40, ADR-0032)', () => {
  const key = 'MFA_MONEY_OWES_HEADERS';
  const sheets = (value: string | undefined) => loadSheetsConfig({ ...validEnv(), [key]: value });
  const refusal = (value: string) => {
    try {
      sheets(value);
    } catch (e) {
      return e as ConfigError;
    }
    return undefined;
  };

  it('parses the three headers, in order', () => {
    expect(sheets(JSON.stringify(testing.TEST_MFA_OWES_HEADERS))[key]).toEqual(testing.TEST_MFA_OWES_HEADERS);
  });

  it.each([
    ['not JSON', 'Sentinela owes Sentinelb'],
    ['two headers', '["Sentinela owes Sentinelb","Sentinelc owes Sentinelb"]'],
    ['no "owes"', '["Sentinela to Sentinelb","Sentinelc owes Sentinelb","Sentinela owes Sentinelc"]'],
    ['only two people', '["Sentinela owes Sentinelb","Sentinelb owes Sentinela","Sentinela owes Sentinelb"]'],
    ['a pair twice', '["Sentinela owes Sentinelb","Sentinelb owes Sentinela","Sentinelc owes Sentinela"]'],
    ['someone owing themselves', '["Sentinela owes Sentinela","Sentinelc owes Sentinelb","Sentinela owes Sentinelc"]'],
  ])('refuses %s, without echoing the names', (_, value) => {
    const err = refusal(value);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err?.message).toContain(key);
    expect(err?.message).not.toContain('Sentinel');
  });

  it('is required, in the Sheets config (so both Lambdas get it), and private', () => {
    expect(statusOf({ ...validEnv(), [key]: '' }, key)?.status).toBe('missing');
    expect(SHEETS_CONFIG_KEYS).toContain(key);
    expect(SHEETS_CONFIG_KEYS).toContain('TAB_MFA_MONEY_TITLE');
    expect(PRIVATE_KEYS).toContain(key);
  });
});

describe('TAB_GROCERY_STORES_TITLE (issue #43)', () => {
  it('is optional: unset turns the store list off', () => {
    const env = validEnv();
    expect(env['TAB_GROCERY_STORES_TITLE']).toBeUndefined();
    expect(loadSheetsConfig(env).TAB_GROCERY_STORES_TITLE).toBeUndefined();
    expect(loadSheetsConfig({ ...env, TAB_GROCERY_STORES_TITLE: '' }).TAB_GROCERY_STORES_TITLE).toBeUndefined();
  });

  it('is in the Sheets config (both Lambdas read the list), trimmed, and not private', () => {
    expect(SHEETS_CONFIG_KEYS).toContain('TAB_GROCERY_STORES_TITLE');
    const env = { ...validEnv(), TAB_GROCERY_STORES_TITLE: ' grocery stores tracked ' };
    expect(loadSheetsConfig(env).TAB_GROCERY_STORES_TITLE).toBe('grocery stores tracked');
    expect(PRIVATE_KEYS).not.toContain('TAB_GROCERY_STORES_TITLE');
  });
});

describe('APP_BASE_URL', () => {
  it.each(['http://localhost:8787', 'https://budget.example.com'])('accepts the origin %s', (url) => {
    expect(statusOf({ ...validEnv(), APP_BASE_URL: url }, 'APP_BASE_URL')?.status).toBe('set');
  });

  it.each(['http://localhost:8787/', 'https://budget.example.com/app', 'ftp://example.com', 'localhost:8787'])(
    'rejects %s (the sign-in redirect URI is built from it)',
    (url) => {
      expect(statusOf({ ...validEnv(), APP_BASE_URL: url }, 'APP_BASE_URL')?.status).toBe('invalid');
    },
  );
});
