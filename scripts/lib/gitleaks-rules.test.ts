import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPrivateGitleaksConfig,
  cleanGroup,
  escapeRegex,
  termGroupsFromEnv,
  termGroupsFromList,
} from './gitleaks-rules.js';

// Synthetic values only. The probe card digits are built at runtime so no 4-digit literal in this file can
// collide with someone's real card last-4 (their private rules scan the whole repo).
const L4 = [9, 8, 7, 6].join('');
const env = {
  PARTNER_NAMES: 'Zelda Quxwell, Zee',
  SELF_NAMES: 'Ownerly Testperson',
  TAB_PARTNER_SPENDING_TITLE: "Zelda's Spending",
  CARD_ROUTES: JSON.stringify({
    [`wellsfargo:${L4}`]: { tab: 'spending', method: 'A' },
    'wellsfargo:1111': { tab: 'spending', method: 'placeholder' },
    'bofa:*': { tab: 'partner_spending', method: 'B' },
  }),
  SELF_EMAILS: 'owner.test@mailhost.test,you@example.com',
  GMAIL_ACCOUNT: 'inbox.test@mailhost.test',
  BUDGET_SPREADSHEET_ID: 'SyntheticSheetId_abcdefghij0123456789',
  BUDGET_SPREADSHEET_ID_PROD: 'SyntheticProdSheet_zyxwvutsrqponmlkjihg',
};

const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0;

describe('escapeRegex', () => {
  it('escapes RE2 metacharacters and single quotes', () => {
    expect(escapeRegex("a.b+c(d)[e]'f")).toBe('a\\.b\\+c\\(d\\)\\[e\\]\\x27f');
  });
});

describe('termGroupsFromEnv', () => {
  it('collects private values per category, skipping placeholders and wildcards', () => {
    const groups = Object.fromEntries(termGroupsFromEnv(env).map((g) => [g.id, cleanGroup(g).terms]));
    expect(groups['private-partner-name']).toEqual(['Zelda Quxwell', 'Quxwell', 'Zelda', 'Zee']);
    expect(groups['private-card-last4']).toEqual([L4]);
    expect(groups['private-email']).toEqual(['owner.test@mailhost.test', 'inbox.test@mailhost.test']);
    expect(groups['private-spreadsheet-id']).toHaveLength(2);
    expect(groups['private-self-name']).toEqual(['Ownerly Testperson']);
  });

  it('rejects invalid CARD_ROUTES without echoing it', () => {
    expect(() => termGroupsFromEnv({ CARD_ROUTES: `{${L4}` })).toThrow(/^CARD_ROUTES is not valid JSON/);
    try {
      termGroupsFromEnv({ CARD_ROUTES: `{${L4}` });
    } catch (e) {
      expect((e as Error).message).not.toContain(L4);
    }
  });

  it('produces no rules from an .env.example-style file', () => {
    const result = buildPrivateGitleaksConfig(
      termGroupsFromEnv({
        SELF_NAMES: 'First Last',
        SELF_EMAILS: 'you@example.com',
        GMAIL_ACCOUNT: 'budget-inbox@example.com',
        CARD_ROUTES: '{"wellsfargo:1111":{"tab":"spending","method":"Autograph Card"},"bofa:*":{}}',
      }),
    );
    expect(result.ruleCount).toBe(0);
    expect(result.toml).toContain('useDefault = true');
  });
});

describe('termGroupsFromList', () => {
  it('classifies newline-separated terms', () => {
    const groups = Object.fromEntries(
      termGroupsFromList(`Zelda Quxwell\n${L4}\n# comment\n\nowner.test@mailhost.test\n`).map((g) => [g.id, g.terms]),
    );
    expect(cleanGroup(termGroupsFromList('Zelda Quxwell')[0]!).terms).toEqual(['Zelda Quxwell', 'Quxwell', 'Zelda']);
    expect(groups['private-term-name']).toContain('Zelda Quxwell');
    expect(groups['private-term-last4']).toEqual([L4]);
    expect(groups['private-term']).toEqual(['owner.test@mailhost.test']);
  });
});

describe('buildPrivateGitleaksConfig', () => {
  it('flags year-like last-4 values', () => {
    expect(buildPrivateGitleaksConfig(termGroupsFromList(`2024\n${L4}`)).yearLikeLast4).toBe(1);
  });

  describe.skipIf(!hasGitleaks)('with the gitleaks binary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bh-gitleaks-'));
    const config = join(dir, 'private.toml');
    writeFileSync(config, buildPrivateGitleaksConfig(termGroupsFromEnv(env)).toml);

    const scan = (text: string) => {
      const r = spawnSync('gitleaks', ['stdin', '--config', config, '--no-banner', '--redact', '--exit-code', '3'], {
        input: text,
        encoding: 'utf8',
      });
      if (r.status !== 0 && r.status !== 3) throw new Error(`gitleaks failed: ${r.stderr}`);
      return r.status === 3;
    };

    it('is a valid config', () => {
      expect(() =>
        execFileSync('gitleaks', ['stdin', '--config', config, '--no-banner'], { input: 'ok', stdio: 'pipe' }),
      ).not.toThrow();
    });

    it.each([
      ['partner full name', 'dinner with Zelda Quxwell'],
      ['partner first name, other case', 'paid zelda back'],
      ['name across a line break', 'Zelda\nQuxwell'],
      ['partner tab title', "write to Zelda's Spending"],
      ['card last 4', `card ending ${L4}.`],
      ['email', 'from: owner.test@mailhost.test'],
      ['spreadsheet id', 'id=SyntheticSheetId_abcdefghij0123456789'],
      ['owner name', 'Ownerly Testperson paid you'],
    ])('blocks %s', (_label, text) => {
      expect(scan(text)).toBe(true);
    });

    it.each([
      ['placeholder digits', 'wellsfargo:1111'],
      ['longer number containing the digits', `order 1${L4}54`],
      ['name inside another word', 'zeldaesque'],
      ['the word partner', 'partner paid you'],
    ])('allows %s', (_label, text) => {
      expect(scan(text)).toBe(false);
    });
  });
});
