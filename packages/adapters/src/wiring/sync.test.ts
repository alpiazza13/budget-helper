import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { SheetsConfig } from '../config.js';
import { fakeGoogle } from '../google/fake-google.js';
import { bedrockProfileOf, sheetsAdapterFactory } from './sync.js';

describe('bedrockProfileOf', () => {
  it('prefers the Bedrock-only profile (the kill-switch role), then AWS_PROFILE', () => {
    expect(bedrockProfileOf({ BEDROCK_AWS_PROFILE: 'bedrock-role', AWS_PROFILE: 'admin' })).toBe('bedrock-role');
    expect(bedrockProfileOf({ AWS_PROFILE: 'admin' })).toBe('admin');
    expect(bedrockProfileOf({})).toBeUndefined();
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
