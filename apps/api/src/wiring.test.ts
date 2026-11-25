import { describe, expect, it } from 'vitest';
import { loadLambdaConfig } from './wiring.js';
import { TEST_SECRET } from './test-helpers.js';

const env = (NODE_ENV: string) => ({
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
});

describe('loadLambdaConfig', () => {
  it('refuses NODE_ENV=test (test sign-in) and development (Swagger UI, no https check)', () => {
    expect(() => loadLambdaConfig(env('test'))).toThrow(/NODE_ENV=test/);
    expect(() => loadLambdaConfig(env('development'))).toThrow(/NODE_ENV=development/);
  });

  it('accepts production', () => {
    expect(loadLambdaConfig(env('production')).NODE_ENV).toBe('production');
  });
});
