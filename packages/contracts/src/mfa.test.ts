import { describe, expect, it } from 'vitest';
import { MfaOwesHeaders, parseMfaOwesHeaders } from './mfa.js';

// Placeholder names only (the real headers name people, ADR-0032).
const HEADERS = ['Partner Name owes First Last', 'Friend One owes First Last', 'Partner Name owes Friend One'];

describe('parseMfaOwesHeaders', () => {
  it('reads each column as "<debtor> owes <creditor>"; the person owed twice is the default payer, listed first', () => {
    const r = parseMfaOwesHeaders(HEADERS);
    expect(r).toEqual({
      ok: true,
      value: {
        columns: [
          { header: HEADERS[0], debtor: 'Partner Name', creditor: 'First Last' },
          { header: HEADERS[1], debtor: 'Friend One', creditor: 'First Last' },
          { header: HEADERS[2], debtor: 'Partner Name', creditor: 'Friend One' },
        ],
        people: ['First Last', 'Partner Name', 'Friend One'],
        defaultPayer: 'First Last',
      },
    });
  });

  it('matches "owes" in any case and names ignoring case', () => {
    const r = parseMfaOwesHeaders(['Aa OWES Bb', 'cc owes bb', 'AA Owes CC']);
    expect(r.ok && r.value.people).toEqual(['Bb', 'Aa', 'cc']);
  });

  it('with nobody owed twice (a cycle), the first person is the default payer', () => {
    const r = parseMfaOwesHeaders(['Aa owes Bb', 'Bb owes Cc', 'Cc owes Aa']);
    expect(r.ok && r.value.defaultPayer).toBe('Aa');
  });

  it.each([
    [['Aa owes Bb', 'Cc owes Bb']],
    [['Aa owes Bb', 'Cc to Bb', 'Aa owes Cc']],
    [['Aa owes Aa', 'Cc owes Bb', 'Aa owes Cc']],
    [['Aa owes Bb', 'Bb owes Aa', 'Cc owes Aa']],
    [['Aa owes Bb', 'Cc owes Bb', 'Dd owes Aa']],
    [[' Aa owes Bb', 'Cc owes Bb', 'Aa owes Cc']],
    [[`${'A'.repeat(40)} owes Bb`, 'Cc owes Bb', 'Aa owes Cc']],
  ])('refuses %j with a problem that names no one', (headers) => {
    const r = parseMfaOwesHeaders(headers);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).not.toMatch(/Aa|Bb|Cc|Dd/);
  });

  it('is the zod schema config and the API use', () => {
    expect(MfaOwesHeaders.safeParse(HEADERS).success).toBe(true);
    expect(MfaOwesHeaders.safeParse(['Aa owes Bb', 'Aa owes Bb', 'Aa owes Bb']).success).toBe(false);
  });
});
