import { describe, expect, it } from 'vitest';
import { PLACEHOLDER, findSurvivors, parseScrubTerms, scrubConfigFromEnv, scrubText } from './scrub.js';

// Synthetic sentinel values only.
const env = {
  SELF_NAMES: 'Zebulon Quixley',
  SELF_EMAILS: 'zeb.q@sentinel-mail.test,other.zeb@sentinel-mail.test',
  PARTNER_NAMES: 'Ximena Válquez,Xime V',
  GMAIL_ACCOUNT: 'budget.box@sentinel-mail.test',
  INGEST_SENDERS: 'alerts@notify.wellsfargo.com,venmo@venmo.com',
  CARD_ROUTES: JSON.stringify({
    'wellsfargo:4821': { tab: 'spending', method: 'A' },
    'bofa:*': { tab: 'partner_spending', method: 'B' },
    'target:2026': { tab: 'spending', method: 'C' },
  }),
  TAB_PARTNER_SPENDING_TITLE: 'Sentinel Tab Title',
  BUDGET_SPREADSHEET_ID: 'SentinelSheetId_0123456789abcdef',
};
const cfg = scrubConfigFromEnv(env, 'Montgomery Fakefriend\nOrvillia => Pal\n# comment\n');

describe('scrubConfigFromEnv', () => {
  it('orders card digits by route key and keeps sender domains', () => {
    expect(cfg.last4s).toEqual(['2026', '4821']); // target:… sorts before wellsfargo:…
    expect(cfg.keepDomains).toEqual(expect.arrayContaining(['notify.wellsfargo.com', 'venmo.com', 'target.com']));
    expect(cfg.literals).toEqual(expect.arrayContaining(['Sentinel Tab Title', 'SentinelSheetId_0123456789abcdef']));
  });

  it('parses scrub terms', () => {
    expect(parseScrubTerms('a\nBob Smith\nCarl => Dude\n# x')).toEqual([
      { term: 'Bob Smith', replacement: PLACEHOLDER.extraTerm },
      { term: 'Carl', replacement: 'Dude' },
    ]);
  });
});

describe('scrubText', () => {
  it('replaces full names and individual names, accent-insensitively', () => {
    expect(scrubText('Ximena Válquez paid you', cfg)).toBe('Partner Name paid you');
    expect(scrubText('XIMENA VALQUEZ paid you', cfg)).toBe('Partner Name paid you');
    expect(scrubText('Hi Ximena,', cfg)).toBe('Hi Partner,');
    expect(scrubText('Zebulon   Quixley sent', cfg)).toBe('First Last sent');
    expect(scrubText('Thanks, Zebulon!', cfg)).toBe('Thanks, First!');
    // Whole words only.
    expect(scrubText('Ximenas', cfg)).toBe('Ximenas');
  });

  it('replaces email addresses but keeps sender domains', () => {
    const out = scrubText(
      'From: zeb.q@sentinel-mail.test to budget.box@sentinel-mail.test cc pal@gmail.com via venmo@venmo.com and TargetCard.Services@email.target.com',
      cfg,
    );
    expect(out).toBe(
      'From: you@example.com to budget-inbox@example.com cc someone@example.com via venmo@venmo.com and TargetCard.Services@email.target.com',
    );
  });

  it('replaces URLs, including ones that embed addresses', () => {
    expect(scrubText('<a href="https://venmo.com/u?e=zeb.q@sentinel-mail.test&t=abc">x</a>', cfg)).toBe(
      '<a href="https://scrubbed.example/">x</a>',
    );
  });

  it('replaces configured last-4s but not dates or amounts that contain the same digits', () => {
    expect(scrubText('credit card ...4821 on 11/10/2026', cfg)).toBe('credit card ...2222 on 11/10/2026');
    expect(scrubText('card ending in 2026.', cfg)).toBe('card ending in 1111.');
    expect(scrubText('$2,026.00 and 2026.50', cfg)).toBe('$2,026.00 and 2026.50');
  });

  it('masks unknown cards and long digit runs', () => {
    expect(scrubText('card ending in 7777, ...5555, ****3333', cfg)).toBe('card ending in 9999, ...9999, ****9999');
    expect(scrubText('Transaction ID 4400123456789012', cfg)).toBe('Transaction ID 0000000000000000');
    expect(scrubText('$1,234.56 STORE 1234', cfg)).toBe('$1,234.56 STORE 1234');
  });

  it('replaces literal private values and extra terms', () => {
    expect(scrubText('tab Sentinel Tab Title id SentinelSheetId_0123456789abcdef', cfg)).toBe(
      'tab scrubbed id scrubbed',
    );
    expect(scrubText('Montgomery Fakefriend paid you; thanks Orvillia', cfg)).toBe('Friend paid you; thanks Pal');
  });

  it('is idempotent', () => {
    const once = scrubText('Ximena Válquez paid zeb.q@sentinel-mail.test ...4821 4400123456789012', cfg);
    expect(scrubText(once, cfg)).toBe(once);
  });
});

describe('findSurvivors', () => {
  it('is empty for scrubbed text', () => {
    const text = scrubText('Ximena Válquez paid Zebulon Quixley $5 on card ...4821 ref 4400123456789012', cfg);
    expect(findSurvivors(text, cfg)).toEqual([]);
  });

  it('reports rule names (never values) for anything left', () => {
    expect(findSurvivors('Hi Ximena', cfg)).toEqual(['partner-name']);
    expect(findSurvivors('Hi Xim&eacute;na V&aacute;lquez', cfg)).toEqual(['partner-name']);
    expect(findSurvivors('Hi Zebulon, card 4821, budget.box@sentinel-mail.test', cfg)).toEqual([
      'card-last4',
      'private-email',
      'self-name',
    ]);
    expect(findSurvivors('id 12345678', cfg)).toEqual(['long-digit-run']);
    expect(findSurvivors('Montgomery Fakefriend', cfg)).toEqual(['scrub-terms']);
    expect(findSurvivors('Sentinel Tab Title', cfg)).toEqual(['private-value']);
  });
});
