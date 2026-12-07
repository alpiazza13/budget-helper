import { parseMfaOwesHeaders, type MfaPeople } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { mfaSplit } from './mfa.js';

/**
 * Placeholder people (the real headers name people, ADR-0032). Columns, as on the real tab:
 * E "Partner Name owes First Last", F "Friend One owes First Last", G "Partner Name owes Friend One".
 */
const parsed = parseMfaOwesHeaders([
  'Partner Name owes First Last',
  'Friend One owes First Last',
  'Partner Name owes Friend One',
]);
if (!parsed.ok) throw new Error(parsed.problem);
const people: MfaPeople = parsed.value;
const [OWNER, FRIEND, PARTNER] = ['First Last', 'Friend One', 'Partner Name'];
const ALL = [OWNER, FRIEND, PARTNER];

const split = (priceCents: number, payer: string, between: readonly string[] = ALL) =>
  mfaSplit({ priceCents, payer, between, people });

describe('mfaSplit', () => {
  it('three ways, each payer: the two others owe a third, in the column linking them to the payer', () => {
    expect(split(3000, OWNER)).toEqual({ ok: true, owesCents: [1000, 1000, null] });
    // The friend paid: the owner owes the friend (F negative), the partner owes the friend (G positive).
    expect(split(3000, FRIEND)).toEqual({ ok: true, owesCents: [null, -1000, 1000] });
    // The partner paid: the owner owes the partner (E negative), the friend owes the partner (G negative).
    expect(split(3000, PARTNER)).toEqual({ ok: true, owesCents: [-1000, null, -1000] });
  });

  it('rounds each share down to the cent: the payer absorbs the leftover (owner decision Q1)', () => {
    expect(split(1000, OWNER)).toEqual({ ok: true, owesCents: [333, 333, null] });
    expect(split(1001, OWNER, [FRIEND, PARTNER])).toEqual({ ok: true, owesCents: [500, 500, null] });
    expect(split(2, OWNER)).toEqual({ ok: true, owesCents: [0, 0, null] });
  });

  it('between two people, the payer included: only that pair column is filled', () => {
    expect(split(3000, OWNER, [OWNER, FRIEND])).toEqual({ ok: true, owesCents: [null, 1500, null] });
    expect(split(3000, PARTNER, [PARTNER, FRIEND])).toEqual({ ok: true, owesCents: [null, null, -1500] });
  });

  it('the payer not included: everyone ticked owes their whole share', () => {
    expect(split(2000, OWNER, [FRIEND, PARTNER])).toEqual({ ok: true, owesCents: [1000, 1000, null] });
  });

  it('a refund (negative price) is split the same way, toward zero', () => {
    expect(split(-1000, OWNER)).toEqual({ ok: true, owesCents: [-333, -333, null] });
  });

  it('matches names ignoring case and spaces', () => {
    expect(split(300, ' first last ', ['FRIEND ONE', 'partner name', OWNER])).toEqual({
      ok: true,
      owesCents: [100, 100, null],
    });
  });

  it('refuses an unknown payer, fewer than two people, only the payer, or an unknown person', () => {
    expect(split(300, 'Someone Else')).toEqual({ ok: false, reason: 'unknown_payer' });
    expect(split(300, OWNER, [FRIEND])).toEqual({ ok: false, reason: 'too_few' });
    expect(split(300, OWNER, [OWNER, OWNER])).toEqual({ ok: false, reason: 'too_few' });
    expect(split(300, OWNER, [])).toEqual({ ok: false, reason: 'too_few' });
    expect(split(300, OWNER, [OWNER, 'Someone Else'])).toEqual({ ok: false, reason: 'unknown_person' });
  });
});
