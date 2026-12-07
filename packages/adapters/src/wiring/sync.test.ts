import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { SheetsConfig, SyncConfig } from '../config.js';
import { fakeGoogle } from '../google/fake-google.js';
import { createSuggester, sheetsAdapterFactory } from './sync.js';

describe('createSuggester', () => {
  const logger = { info() {}, warn() {}, error() {} };
  const config = (over: Partial<SyncConfig>) => ({ SUGGESTER: 'off', ...over }) as SyncConfig;

  it('builds no AI for off and fake, whatever keys are set', () => {
    expect(createSuggester(config({ SUGGESTER: 'off' }), logger)).toMatchObject({ modelId: 'off', usesAi: false });
    expect(createSuggester(config({ SUGGESTER: 'fake' }), logger)).toMatchObject({ modelId: 'fake', usesAi: false });
  });

  it('builds Claude with the configured model, and refuses without a key (e.g. `pnpm eval` with AI off)', () => {
    const ai = config({ ANTHROPIC_API_KEY: 'sk-ant-test-placeholder', ANTHROPIC_MODEL_ID: 'test-model' });
    expect(createSuggester(ai, logger, 'anthropic')).toMatchObject({ modelId: 'test-model', usesAi: true });
    expect(() => createSuggester(config({ ANTHROPIC_MODEL_ID: 'test-model' }), logger, 'anthropic')).toThrow(
      /ANTHROPIC_API_KEY and ANTHROPIC_MODEL_ID must be set/,
    );
  });
});

describe('sheetsAdapterFactory', () => {
  // A throwaway key generated per run, written to a temp dir: synthetic, never a real credential.
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const dir = mkdtempSync(join(tmpdir(), 'bh-factory-'));
  writeFileSync(
    join(dir, 'sa.json'),
    JSON.stringify({
      type: 'service_account',
      client_email: 'sa@project.iam.gserviceaccount.com',
      private_key: privateKey,
    }),
    { mode: 0o600 },
  );
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const config: SheetsConfig = {
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: 'sa.json', // relative: resolved against baseDir
    BUDGET_SPREADSHEET_ID: 'SheetId_0123456789abcdefghij',
    TAB_SPENDING_TITLE: 'Spending',
    TAB_PARTNER_SPENDING_TITLE: 'Partner tab',
    TAB_CALCIO_TITLE: 'calcio',
    TAB_MFA_MONEY_TITLE: 'mfa money',
    MFA_MONEY_OWES_HEADERS: [
      'Partner Name owes First Last',
      'Friend One owes First Last',
      'Partner Name owes Friend One',
    ],
  };
  const header = {
    path: /\/values\/'Spending'!A1:F1\?/,
    body: { values: [['Date', 'Description', 'Category', 'Method', 'Price', 'Period']] },
  };
  const put = { method: 'PUT', path: /valueInputOption=USER_ENTERED/, body: { updatedCells: 1 } };

  it('adapters share one client (one access token) but each runs its own header check (DESIGN §10)', async () => {
    const fake = fakeGoogle([header, put, header, put]);
    const newSheets = sheetsAdapterFactory(config, dir, { fetchImplementation: fake.fetch, retries: 0 });
    const first = newSheets();
    const second = newSheets();
    expect(second).not.toBe(first);
    await first.writeCell('spending', 7, 'E', 21.25);
    await second.writeCell('spending', 8, 'E', 4);
    expect(fake.pending).toEqual([]); // both header checks happened
    expect(fake.calls.filter((c) => decodeURIComponent(c.url.pathname).endsWith('A1:F1'))).toHaveLength(2);
    expect(fake.tokenRequests).toHaveLength(1);
  });

  it('reads the key file once, when the factory is made: a missing key fails then, not per request', () => {
    expect(() => sheetsAdapterFactory({ ...config, GOOGLE_SERVICE_ACCOUNT_KEY_FILE: 'missing.json' }, dir)).toThrow();
  });
});
