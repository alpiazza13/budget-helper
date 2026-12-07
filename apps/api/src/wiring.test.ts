import { describe, expect, it } from 'vitest';
import { loadLambdaConfig } from './wiring.js';
import { TEST_SECRET } from './test-helpers.js';

// Synthetic values only (CLAUDE.md rule 1).
const env = (NODE_ENV: string, extra: Record<string, string> = {}) => ({
  NODE_ENV,
  APP_BASE_URL: 'https://budget.example.com',
  API_PORT: '8787',
  LOGIN_OAUTH_CLIENT_ID: 'login-client-id',
  LOGIN_OAUTH_CLIENT_SECRET: 'login-client-secret',
  SESSION_JWT_SECRET: TEST_SECRET,
  AWS_REGION: 'us-east-1',
  TABLE_PREFIX: 'bh-test-',
  BLOB_STORE: 's3',
  BLOB_S3_BUCKET: 'bucket',
  SELF_NAMES: 'First Last',
  SELF_EMAILS: 'you@example.com',
  PARTNER_NAMES: 'Partner Name',
  VENMO_DIRECT_OWNER: 'partner',
  GMAIL_ACCOUNT: 'inbox@example.com',
  GMAIL_OAUTH_CLIENT_ID: 'gmail-client',
  GMAIL_OAUTH_CLIENT_SECRET: 'gmail-secret',
  GMAIL_REFRESH_TOKEN: 'refresh-token',
  GMAIL_RESOLVE_ACTION: 'trash',
  CALCIO_SUBJECT_REGEX: '^calcio update$',
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: '/var/task/sa.json',
  BUDGET_SPREADSHEET_ID: 'SheetId_0123456789abcdefghij',
  TAB_SPENDING_TITLE: 'Spending',
  TAB_PARTNER_SPENDING_TITLE: 'Partner tab',
  TAB_CALCIO_TITLE: 'calcio',
  TAB_MFA_MONEY_TITLE: 'mfa money',
  MFA_MONEY_OWES_HEADERS:
    '["Partner Name owes First Last","Friend One owes First Last","Partner Name owes Friend One"]',
  CARD_ROUTES: JSON.stringify({ 'wellsfargo:1111': { tab: 'spending', method: 'Card A' } }),
  SUGGESTER: 'off',
  SYNC_FUNCTION_NAME: 'bh-prod-sync',
  ...extra,
});

describe('loadLambdaConfig', () => {
  it('refuses NODE_ENV=test (test sign-in) and development (Swagger UI, no https check)', () => {
    expect(() => loadLambdaConfig(env('test'))).toThrow(/NODE_ENV=test/);
    expect(() => loadLambdaConfig(env('development'))).toThrow(/NODE_ENV=development/);
  });

  it('accepts production', () => {
    expect(loadLambdaConfig(env('production')).NODE_ENV).toBe('production');
  });

  it('refuses a missing SYNC_FUNCTION_NAME (Sync now would run sync inside the API Lambda)', () => {
    expect(() => loadLambdaConfig(env('production', { SYNC_FUNCTION_NAME: '' }))).toThrow(/SYNC_FUNCTION_NAME/);
  });
});
