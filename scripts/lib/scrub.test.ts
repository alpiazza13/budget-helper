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

  it('masks unknown cards in other wordings too', () => {
    expect(scrubText('Card ending 7766, card #5544, acct x7766, card - 3344, account number 1212', cfg)).toBe(
      'Card ending 9999, card #9999, acct x9999, card - 9999, account number 9999',
    );
  });

  it('replaces links without a scheme', () => {
    expect(scrubText('see venmo.com/u/Some-Person-7 or www.example.org/~someone.', cfg)).toBe(
      'see https://scrubbed.example/ or https://scrubbed.example/',
    );
  });

  it('never keeps webmail domains, even if a sender there is allowlisted', () => {
    const webmail = scrubConfigFromEnv({ ...env, INGEST_SENDERS: 'alerts@gmail.com,venmo@venmo.com' });
    expect(webmail.keepDomains).not.toContain('gmail.com');
    expect(scrubText('pal@gmail.com', webmail)).toBe('someone@example.com');
  });

  it('replaces literal private values and extra terms', () => {
    expect(scrubText('tab Sentinel Tab Title id SentinelSheetId_0123456789abcdef', cfg)).toBe(
      'tab scrubbed id scrubbed',
    );
    expect(scrubText('Montgomery Fakefriend paid you; thanks Orvillia', cfg)).toBe('Friend paid you; thanks Pal');
  });

  it('replaces greeting names the config does not know, but not placeholders', () => {
    expect(scrubText('Hello BARTHOLOMEW,\nHi Zeb!', cfg)).toBe('Hello Customer,\nHi Customer!');
    expect(scrubText('Hi Ximena,', cfg)).toBe('Hi Partner,');
    expect(scrubText('Hello there how are you', cfg)).toBe('Hello there how are you');
    expect(scrubText('Hello Jonathan Q. Smith, your card', cfg)).toBe('Hello Customer, your card');
    expect(scrubText('Dear Partner Name, and Hi Pal!', cfg)).toBe('Dear Partner Name, and Hi Pal!');
  });

  it('replaces payment-app usernames but not CSS at-rules or addresses', () => {
    expect(scrubText('Sent to\n@some_handle13 and @Some-Person-2', cfg)).toBe('Sent to\n@venmo-user and @venmo-user');
    expect(scrubText('@media (max-width: 600px) {} @font-face {}', cfg)).toBe(
      '@media (max-width: 600px) {} @font-face {}',
    );
    expect(scrubText('pal@venmo.com', cfg)).toBe('pal@venmo.com');
  });

  it('zeroes transaction IDs and UUIDs', () => {
    expect(scrubText('Transaction ID\n\n1MH65387RH294221A', cfg)).toBe('Transaction ID\n\n00000000000000000');
    expect(scrubText('Transaction ID</td><td>7M119997AT013543D', cfg)).toBe('Transaction ID</td><td>00000000000000000');
    expect(scrubText('ref 4577719f-626d-4a54-94ad-0d4d7b0a5bf6', cfg)).toBe('ref 00000000-0000-0000-0000-000000000000');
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
      'card-number',
      'private-email',
      'self-name',
    ]);
    expect(findSurvivors('id 12345678', cfg)).toEqual(['long-digit-run']);
    expect(findSurvivors('Montgomery Fakefriend', cfg)).toEqual(['scrub-terms']);
    expect(findSurvivors('Sentinel Tab Title', cfg)).toEqual(['private-value']);
    expect(findSurvivors('Sent to @someone', cfg)).toEqual(['handle']);
    expect(findSurvivors('Transaction ID 1MH65387RH294221A', cfg)).toEqual(['transaction-id']);
    expect(findSurvivors('Sent to @venmo-user, Transaction ID 00000000000', cfg)).toEqual([]);
    expect(findSurvivors('acct x5544', cfg)).toEqual(['card-number']);
    expect(findSurvivors('card ending in 9999 and ...1111', cfg)).toEqual([]);
    expect(findSurvivors('venmo.com/u/Some-Person', cfg)).toEqual(['url']);
  });
});
