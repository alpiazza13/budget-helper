import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

// Start from .env.example and fill every blank with a synthetic sentinel value.
const fills: Record<string, string> = {
  PARTNER_NAMES: 'Sentinelpartner',
  GMAIL_OAUTH_CLIENT_ID: 'sentinel-gmail-client',
  GMAIL_OAUTH_CLIENT_SECRET: 'sentinel-gmail-secret',
  GMAIL_REFRESH_TOKEN: 'sentinel-refresh-token',
  BUDGET_SPREADSHEET_ID: 'SentinelSheetId_0123456789abcdef',
  TAB_PARTNER_SPENDING_TITLE: 'SentinelPartnerTab',
  LOGIN_OAUTH_CLIENT_ID: 'sentinel-login-client',
  LOGIN_OAUTH_CLIENT_SECRET: 'sentinel-login-secret',
  SESSION_JWT_SECRET: Buffer.alloc(48, 9).toString('base64'),
  ANTHROPIC_API_KEY: 'sk-ant-sentinel-key-value',
  ANTHROPIC_MODEL_ID: 'sentinel-model-id',
};

function syntheticEnv(overrides: Record<string, string | null> = {}): string {
  const lines = readFileSync(join(root, '.env.example'), 'utf8').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const m = /^([A-Z][A-Z0-9_]*)=/.exec(line);
    if (!m?.[1]) {
      out.push(line);
      continue;
    }
    const key = m[1];
    if (overrides[key] === null) continue;
    const value = overrides[key] ?? fills[key];
    out.push(value === undefined ? line : `${key}=${JSON.stringify(value)}`);
  }
  return out.join('\n');
}

function run(envText: string) {
  const dir = mkdtempSync(join(tmpdir(), 'bh-config-'));
  const file = join(dir, '.env');
  writeFileSync(file, envText);
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/config-check.ts'), '--env', file], {
    cwd: root,
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('pnpm config:check', () => {
  it('passes on a complete env and prints statuses only', () => {
    const { code, out } = run(syntheticEnv());
    expect(out).toContain('Config OK.');
    expect(code).toBe(0);
    expect(out).toMatch(/^PARTNER_NAMES\s+set$/m);
    expect(out).toMatch(/^BLOB_S3_BUCKET\s+unset \(optional\)$/m);
    for (const value of Object.values(fills)) expect(out).not.toContain(value);
  }, 30_000);

  it('exits 1 and names the problem keys without values', () => {
    const { code, out } = run(
      syntheticEnv({ GMAIL_REFRESH_TOKEN: null, API_PORT: 'sentinel-port', EXTRA_TYPO: 'sentinel-typo' }) +
        '\nEXTRA_TYPO=sentinel-typo\n',
    );
    expect(code).toBe(1);
    expect(out).toMatch(/^GMAIL_REFRESH_TOKEN\s+missing$/m);
    expect(out).toMatch(/^API_PORT\s+invalid \(/m);
    expect(out).toMatch(/^EXTRA_TYPO\s+unknown key \(ignored\)$/m);
    expect(out).not.toContain('sentinel');
    expect(out).not.toContain('Sentinel');
  }, 30_000);

  it('counts malformed lines without printing them', () => {
    const { code, out } = run(syntheticEnv() + '\nPARTNER_NAMES Sentinelmalformed Q=1\nSentinelother Quux = x\n');
    expect(code).toBe(0);
    expect(out).toContain('2 malformed line(s) ignored');
    expect(out).not.toContain('Sentinelmalformed');
    expect(out).not.toContain('Sentinelother');
  }, 30_000);

  it('exits 1 when the env file does not exist', () => {
    const r = spawnSync(
      process.execPath,
      ['--import', 'tsx', join(root, 'scripts/config-check.ts'), '--env', join(tmpdir(), 'bh-nope', '.env')],
      { cwd: root, encoding: 'utf8' },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No env file');
  }, 30_000);
});
