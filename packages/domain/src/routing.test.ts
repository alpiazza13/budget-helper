import type { Envelope } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { venmoDedupeKey } from './dedupe.js';
import { classifyCounterparty, normalizePersonName, routeCard, venmoOwner, type CardRoutes } from './routing.js';

const routes: CardRoutes = {
  'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' },
  'wellsfargo:2222': { tab: 'spending', method: 'Bilt Card' },
  'bofa:*': { tab: 'partner_spending', method: 'Credit Card' },
  'target:*': { tab: 'spending', method: 'Target Card' },
};

describe('routeCard', () => {
  it('uses the exact last 4 first', () => {
    expect(routeCard('wellsfargo', '2222', routes)).toEqual({
      kind: 'routed',
      tab: 'spending',
      method: 'Bilt Card',
      key: 'wellsfargo:2222',
    });
  });
  it('falls back to the issuer wildcard, with or without a last 4', () => {
    expect(routeCard('bofa', '9999', routes)).toMatchObject({ kind: 'routed', tab: 'partner_spending', key: 'bofa:*' });
    expect(routeCard('target', undefined, routes)).toMatchObject({ kind: 'routed', key: 'target:*' });
  });
  it('is unknown for an unrouted card', () => {
    expect(routeCard('wellsfargo', '9999', routes)).toEqual({ kind: 'unknown' });
    expect(routeCard('wellsfargo', undefined, routes)).toEqual({ kind: 'unknown' });
  });
  it('ignores inherited object keys', () => {
    expect(
      routeCard('wellsfargo', undefined, Object.create({ 'wellsfargo:*': routes['bofa:*'] }) as CardRoutes),
    ).toEqual({ kind: 'unknown' });
  });
});

const identity = {
  selfEmails: ['you@example.com', 'Alt@Example.com'],
  selfNames: ['First Last'],
  partnerNames: ['Partner Name', 'Párt Ner'],
  venmoDirectOwner: 'partner' as const,
};

describe('venmoOwner', () => {
  it('forwarded by self → self; direct → VENMO_DIRECT_OWNER; forwarded by anyone else → unknown', () => {
    expect(venmoOwner({ kind: 'forwarded', by: 'alt@example.com' }, identity)).toBe('self');
    const direct: Envelope = { kind: 'direct', to: ['someone@example.com'] };
    expect(venmoOwner(direct, identity)).toBe('partner');
    expect(venmoOwner({ kind: 'direct', to: [] }, identity)).toBe('partner');
    expect(venmoOwner(direct, { ...identity, venmoDirectOwner: 'self' })).toBe('self');
    expect(venmoOwner({ kind: 'forwarded', by: 'stranger@example.com' }, identity)).toBe('unknown');
  });
  it('a direct (auto-forwarded) copy addressed to one of SELF_EMAILS is the owner’s', () => {
    expect(venmoOwner({ kind: 'direct', to: ['someone@example.com', 'alt@example.com'] }, identity)).toBe('self');
  });
});

describe('classifyCounterparty', () => {
  it('matches whole names ignoring case, accents, punctuation and spacing', () => {
    expect(classifyCounterparty('partner  name', identity)).toBe('partner');
    expect(classifyCounterparty('Part Ner', identity)).toBe('partner');
    expect(classifyCounterparty('FIRST LAST', identity)).toBe('self');
    expect(classifyCounterparty('First-Last', identity)).toBe('self');
  });
  it('treats partial names and others as friends', () => {
    expect(classifyCounterparty('Partner', identity)).toBe('friend');
    expect(classifyCounterparty('Some Friend', identity)).toBe('friend');
    expect(classifyCounterparty('  ', identity)).toBe('friend');
  });
  it('normalizes names', () => {
    expect(normalizePersonName("  José  O'Brien ")).toBe('jose o brien');
  });
});

describe('venmoDedupeKey', () => {
  const event = { amountCents: 2500, date: '2026-11-10' };
  it('gives both copies of a self↔partner transfer the same key', () => {
    // Owner's account: "You paid Partner Name $25" (forwarded by self).
    const fromOwner = venmoDedupeKey({ ...event, direction: 'paid' }, 'self', 'partner');
    // Partner's account: "First Last paid you $25" (direct).
    const fromPartner = venmoDedupeKey({ ...event, direction: 'received' }, 'partner', 'self');
    expect(fromOwner).toBe('venmo:self:partner:2500:2026-11-10');
    expect(fromPartner).toBe(fromOwner);
  });
  it('distinguishes direction, amount and date', () => {
    expect(venmoDedupeKey({ ...event, direction: 'received' }, 'self', 'partner')).toBe(
      'venmo:partner:self:2500:2026-11-10',
    );
    expect(venmoDedupeKey({ ...event, amountCents: 2501, direction: 'paid' }, 'self', 'partner')).not.toBe(
      venmoDedupeKey({ ...event, direction: 'paid' }, 'self', 'partner'),
    );
  });
  it('gives friend payments (and self-to-self) no key', () => {
    expect(venmoDedupeKey({ ...event, direction: 'paid' }, 'self', 'friend')).toBeUndefined();
    expect(venmoDedupeKey({ ...event, direction: 'received' }, 'partner', 'friend')).toBeUndefined();
    expect(venmoDedupeKey({ ...event, direction: 'paid' }, 'self', 'self')).toBeUndefined();
  });
});
