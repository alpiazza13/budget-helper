import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KEYS_REQUIRING_RULES,
  buildPrivateGitleaksConfig,
  cleanGroup,
  domainTerms,
  escapeRegex,
  termGroupsFromEnv,
  termGroupsFromList,
} from './gitleaks-rules.js';

// Synthetic values only. The probe card digits are built at runtime so no 4-digit literal in this file can
// collide with someone's real card last-4 (their private rules scan the whole repo).
const L4 = [9, 8, 7, 6].join('');
const SESSION_SECRET = Buffer.alloc(32, 0x5a).toString('base64');
const REFRESH_TOKEN = `1//0synthetic-refresh-${'x'.repeat(20)}`;
const env = {
  PARTNER_NAMES: 'Zelda Quxwell, Zee, Zoë Ålund',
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
  GMAIL_OAUTH_CLIENT_SECRET: 'synthetic-gmail-client-secret',
  GMAIL_REFRESH_TOKEN: REFRESH_TOKEN,
  LOGIN_OAUTH_CLIENT_SECRET: 'synthetic-login-client-secret',
  SESSION_JWT_SECRET: SESSION_SECRET,
};

const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0;

const termsById = (groups: ReturnType<typeof termGroupsFromEnv>) =>
  Object.fromEntries(groups.map((g) => [g.id, cleanGroup(g).terms]));

describe('escapeRegex', () => {
  it('escapes RE2 metacharacters; apostrophes match straight or curly', () => {
    expect(escapeRegex("a.b+c(d)[e]'f’g")).toBe('a\\.b\\+c\\(d\\)\\[e\\][\\x27’]f[\\x27’]g');
  });
});

describe('termGroupsFromEnv', () => {
  it('collects private values per category, skipping placeholders and wildcards', () => {
    const groups = termsById(termGroupsFromEnv(env));
    expect(groups['private-partner-name']).toEqual([
      'Zelda Quxwell',
      'Zoë Ålund',
      'Quxwell',
      'Zelda',
      'Ålund',
      'Zee',
      'Zoë',
    ]);
    expect(groups['private-card-last4']).toEqual([L4]);
    expect(groups['private-email']).toEqual(['owner.test@mailhost.test', 'inbox.test@mailhost.test']);
    expect(groups['private-spreadsheet-id']).toHaveLength(2);
    expect(groups['private-self-name']).toEqual(['Ownerly Testperson']);
    expect(groups['private-secret']).toHaveLength(4);
  });

  it.each(KEYS_REQUIRING_RULES)('turns %s into a rule', (key) => {
    // A distinct synthetic value per key, shaped so that key's parser accepts it.
    const mfa = ['Synthpa owes Synthpb', 'Synthpc owes Synthpb', 'Synthpa owes Synthpc'];
    const value =
      key === 'CARD_ROUTES'
        ? JSON.stringify({ [`issuer:${L4}`]: { tab: 'spending', method: 'X' } })
        : key === 'MFA_MONEY_OWES_HEADERS'
          ? JSON.stringify(mfa)
          : `Synthvalue${key.replaceAll('_', '').toLowerCase()}`;
    const expected = key === 'CARD_ROUTES' ? L4 : key === 'MFA_MONEY_OWES_HEADERS' ? mfa[0] : value;
    const terms = termGroupsFromEnv({ [key]: value }).flatMap((g) => cleanGroup(g).terms);
    expect(terms).toContain(expected);
  });

  it('blocks the MFA owes headers and each person they name (names under 3 letters only inside a header)', () => {
    const headers = ['Zq owes Synthowner', 'Synthfriend Kay owes Synthowner', 'Zq owes Synthfriend Kay'];
    const groups = termsById(termGroupsFromEnv({ MFA_MONEY_OWES_HEADERS: JSON.stringify(headers) }));
    expect(groups['private-mfa-owes']?.toSorted()).toEqual(headers.toSorted());
    expect(groups['private-mfa-people']?.toSorted()).toEqual(['Kay', 'Synthfriend', 'Synthfriend Kay', 'Synthowner']);
    expect(() => termGroupsFromEnv({ MFA_MONEY_OWES_HEADERS: 'not json' })).toThrow(/not valid JSON/);
  });

  it('blocks the app domain and the domain under it, never a bare suffix or the placeholder', () => {
    expect(domainTerms('budget.synthdomain.test')).toEqual(['budget.synthdomain.test', 'synthdomain.test']);
    expect(domainTerms(' synthdomain.test ')).toEqual(['synthdomain.test']);
    expect(domainTerms(undefined)).toEqual([]);
    // A trailing dot, a deeper subdomain, and a two-part ending that must never become a term on its own.
    expect(domainTerms('budget.synthdomain.test.')).toEqual(['budget.synthdomain.test', 'synthdomain.test']);
    expect(domainTerms('app.budget.synthdomain.test')).toEqual(['app.budget.synthdomain.test', 'synthdomain.test']);
    expect(domainTerms('budget.synthdomain.co.uk')).toEqual(['budget.synthdomain.co.uk']);
    const terms = termsById(termGroupsFromEnv({ WEB_DOMAIN: 'budget.example.com' }));
    expect(terms['private-domain']).toEqual([]);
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
        // The default label is in the code and docs, so setting it explicitly must not block them.
        PARTNER_REVIEW_LABEL: 'Ask Partner',
        PARTNER_TAB_LABEL: 'Partner Spending',
        // The public site name is everywhere in the repo: setting APP_NAME to it must not block anything.
        APP_NAME: 'Budget Helper',
      }),
    );
    expect(result.ruleCount).toBe(0);
    expect(result.toml).toContain('useDefault = true');
  });
});

describe('termGroupsFromList', () => {
  it('splits only `name:` lines; everything else is an exact literal', () => {
    const groups = termsById(
      termGroupsFromList(
        `name: Zelda Quxwell\nShared Spending\n${L4}\n# comment\n\nowner.test@mailhost.test\nNAME:Zee\n`,
      ),
    );
    expect(groups['private-term-name']).toEqual(['Zelda Quxwell', 'Quxwell', 'Zelda', 'Zee']);
    expect(groups['private-term-last4']).toEqual([L4]);
    expect(groups['private-term']).toEqual(['owner.test@mailhost.test', 'Shared Spending']);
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
    const listConfig = join(dir, 'list.toml');
    writeFileSync(
      listConfig,
      buildPrivateGitleaksConfig(termGroupsFromList('name: Zelda Quxwell\nShared Spending\n')).toml,
    );

    const scan = (text: string, cfg = config) => {
      const r = spawnSync('gitleaks', ['stdin', '--config', cfg, '--no-banner', '--redact', '--exit-code', '3'], {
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
      ['name at start of text', 'Zelda paid'],
      ['accented first name', 'hello Zoë there'],
      ['accented name alone', 'Zoë'],
      ['name starting with an accented letter', 'Ålund was here'],
      ['partner tab title', "write to Zelda's Spending"],
      ['partner tab title, curly apostrophe', 'write to Zelda’s Spending'],
      ['card last 4', `card ending ${L4}.`],
      ['email', 'from: owner.test@mailhost.test'],
      ['spreadsheet id', 'id=SyntheticSheetId_abcdefghij0123456789'],
      ['owner name', 'Ownerly Testperson paid you'],
      ['session secret', `secret ${SESSION_SECRET}`],
      ['refresh token', REFRESH_TOKEN],
    ])('blocks %s', (_label, text) => {
      expect(scan(text)).toBe(true);
    });

    it.each([
      ['placeholder digits', 'wellsfargo:1111'],
      ['longer number containing the digits', `order 1${L4}54`],
      ['name inside another word', 'zeldaesque'],
      ['accented name inside another word', 'Zoëtrope'],
      ['the word partner', 'partner paid you'],
    ])('allows %s', (_label, text) => {
      expect(scan(text)).toBe(false);
    });

    it('PRIVATE_TERMS literals are not split into common words', () => {
      expect(scan('the Shared Spending tab', listConfig)).toBe(true);
      expect(scan('Spending report', listConfig)).toBe(false);
      expect(scan('paid zelda', listConfig)).toBe(true);
    });
  });
});
