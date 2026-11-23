import type { ParsedEvent } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { venmoDedupeLookupKeys, venmoLinkDecision } from './dedupe.js';
import { duplicateWarnings, pendingEntries } from './duplicates.js';
import { allSuggestionsResolved } from './trash.js';

const identity = { selfEmails: ['you@example.com'], venmoDirectOwner: 'partner' as const };

describe('venmoDedupeLookupKeys', () => {
  it('own date first, then ±1 day (across a month end)', () => {
    expect(
      venmoDedupeLookupKeys({ direction: 'paid', amountCents: 500, date: '2026-11-30' }, 'self', 'partner'),
    ).toEqual([
      'venmo:self:partner:500:2026-11-30',
      'venmo:self:partner:500:2026-11-29',
      'venmo:self:partner:500:2026-12-01',
    ]);
  });
  it('nothing for a friend payment', () => {
    expect(
      venmoDedupeLookupKeys({ direction: 'paid', amountCents: 500, date: '2026-11-30' }, 'self', 'friend'),
    ).toEqual([]);
  });
});

describe('venmoLinkDecision', () => {
  const fromSelf: ParsedEvent = {
    type: 'venmo_payment',
    direction: 'paid',
    counterpartyName: 'Partner Name',
    amountCents: 500,
    note: '',
    date: '2026-11-30',
    envelope: { kind: 'forwarded', by: 'you@example.com' },
  };
  const existing = { sourceMessageIds: ['m1'], parsedEvent: fromSelf };

  it('links the other account’s copy', () => {
    expect(venmoLinkDecision(existing, 'm2', 'partner', identity)).toBe('link');
  });
  it('keeps a second copy from the same account separate (a second transfer)', () => {
    expect(venmoLinkDecision(existing, 'm2', 'self', identity)).toBe('separate');
  });
  it('keeps a third copy separate', () => {
    expect(venmoLinkDecision({ ...existing, sourceMessageIds: ['m1', 'm2'] }, 'm3', 'partner', identity)).toBe(
      'separate',
    );
  });
  it('recognizes a message that is already linked (a re-run)', () => {
    expect(venmoLinkDecision({ ...existing, sourceMessageIds: ['m1', 'm2'] }, 'm2', 'partner', identity)).toBe(
      'already_linked',
    );
  });
  it('does not link to a suggestion whose first copy has an unknown owner', () => {
    const unknown = { ...fromSelf, envelope: { kind: 'forwarded' as const, by: 'stranger@example.com' } };
    expect(venmoLinkDecision({ sourceMessageIds: ['m1'], parsedEvent: unknown }, 'm2', 'partner', identity)).toBe(
      'separate',
    );
  });
});

describe('duplicateWarnings', () => {
  const append = {
    type: 'append' as const,
    tabKey: 'spending' as const,
    row: { date: '2026-11-20', description: 'x', category: 'y', method: 'z', priceCents: 2350 },
  };
  it('flags an append matching a sheet row or a pending append, by tab, date and amount', () => {
    const sheet = [{ tabKey: 'spending' as const, date: '2026-11-20', priceCents: 2350, source: 'sheet' as const }];
    expect(duplicateWarnings([append], sheet)).toMatchObject([{ code: 'possible_duplicate', opIndex: 0 }]);
    expect(duplicateWarnings([append], pendingEntries([append]))[0]?.message).toMatch(/pending/);
  });
  it('ignores other tabs, dates, amounts and adjusts', () => {
    const other = [
      { tabKey: 'partner_spending' as const, date: '2026-11-20', priceCents: 2350, source: 'sheet' as const },
      { tabKey: 'spending' as const, date: '2026-11-21', priceCents: 2350, source: 'sheet' as const },
      { tabKey: 'spending' as const, date: '2026-11-20', priceCents: 2351, source: 'sheet' as const },
    ];
    expect(duplicateWarnings([append], other)).toEqual([]);
    expect(
      duplicateWarnings([{ type: 'adjust', tabKey: 'spending', deltaCents: -2350 }], pendingEntries([append])),
    ).toEqual([]);
  });
});

describe('allSuggestionsResolved', () => {
  it('only when every linked suggestion is published or rejected', () => {
    expect(allSuggestionsResolved(['published', 'rejected'])).toBe(true);
    expect(allSuggestionsResolved(['published', 'pending'])).toBe(false);
    expect(allSuggestionsResolved(['publish_failed'])).toBe(false);
    expect(allSuggestionsResolved([])).toBe(false);
  });
});
