import type { FallbackExtraction } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { newCategoryWarnings } from './categories.js';
import {
  MAX_FALLBACK_TEXT,
  amountFromQuote,
  fallbackDraft,
  fallbackRequest,
  type FallbackRequest,
} from './fallback.js';
import type { MessageView } from './parsers/types.js';
import { placeholderEnrichment } from './suggestion-builder.js';

const ctx = { selfEmails: ['you@example.com'], names: { selfNames: ['First Last'], partnerNames: ['Jane Doe'] } };
// 2026-11-21T02:30Z is still Nov 20 in New York.
const internalDate = Date.parse('2026-11-21T02:30:00.000Z');

const view = (over: Partial<MessageView> = {}): MessageView => ({
  id: 'm1',
  internalDate,
  envelopeFrom: 'you@example.com',
  envelopeTo: ['budget@example.com'],
  forwarded: false,
  from: 'you@example.com',
  subject: 'groceries',
  text: 'today I went to Whole Foods and paid 15 dollars for groceries',
  ...over,
});

const full: FallbackExtraction = {
  relevant: true,
  tabKey: 'spending',
  description: 'Groceries at Whole Foods',
  category: 'Groceries',
  period: 'Whole Foods',
  method: 'Cash',
  date: '2026-11-20',
  amountText: '15',
  confidence: 0.9,
};

describe('fallbackRequest', () => {
  it("describes the owner's note: New York date, sender class, redacted text", () => {
    const req = fallbackRequest(view({ text: 'Jane Doe paid 15, call 212-555-0100' }), undefined, ctx);
    expect(req).toMatchObject({
      mode: 'full',
      sender: { kind: 'owner' },
      sentDate: '2026-11-20',
      text: '[partner] paid 15, call [phone]',
      truncated: false,
    });
    expect(req).not.toHaveProperty('forwardedBy');
  });

  it('marks known senders judgment-only and gives other senders as a domain, never an address', () => {
    const req = fallbackRequest(view({ from: 'alerts@bank.example' }), 'wellsfargo-card', ctx);
    expect(req.mode).toBe('judgment_only');
    expect(req.parserId).toBe('wellsfargo-card');
    expect(req.sender).toEqual({ kind: 'other', domain: 'bank.example' });
  });

  it('says who forwarded it and caps the text', () => {
    const fwd = fallbackRequest(
      view({ forwarded: true, envelopeFrom: 'someone@example.org', text: 'x'.repeat(MAX_FALLBACK_TEXT + 5) }),
      undefined,
      ctx,
    );
    expect(fwd.forwardedBy).toBe('other');
    expect(fwd.text).toHaveLength(MAX_FALLBACK_TEXT);
    expect(fwd.truncated).toBe(true);
  });
});

describe('amountFromQuote', () => {
  const text = 'paid 15 dollars, then $1,234.50, and 15.75 later';
  it('accepts a quote that appears as a whole token', () => {
    expect(amountFromQuote('15', text)).toBe(1500);
    expect(amountFromQuote('$1,234.50', text)).toBe(123450);
    expect(amountFromQuote('15 dollars', text)).toBe(1500);
    expect(amountFromQuote('15.75', text)).toBe(1575);
  });
  it('rejects quotes that are not in the text, partial matches, and non-amounts', () => {
    expect(amountFromQuote('20', text)).toBeUndefined();
    expect(amountFromQuote('1,234', text)).toBeUndefined();
    expect(amountFromQuote('1.5', 'total 1.50')).toBeUndefined();
    expect(amountFromQuote('5', text)).toBeUndefined();
    expect(amountFromQuote('15 or 20', text)).toBeUndefined();
    expect(amountFromQuote('0', 'paid 0')).toBeUndefined();
    expect(amountFromQuote('fifteen', 'fifteen')).toBeUndefined();
  });
  it('never takes a number out of a date, time, code, ordinal or year', () => {
    const receipt = 'Nov 20, 2026 1:14 PM, flight UA1234, order #77, due 11/15/2026, the 15th, total $9.50';
    for (const q of ['14', '1234', '77', '15', '2026', '20', '11']) {
      expect(amountFromQuote(q, receipt), q).toBeUndefined();
    }
    expect(amountFromQuote('$9.50', receipt)).toBe(950);
    expect(amountFromQuote('15,', 'paid 15, then left')).toBe(1500);
  });
});

describe('fallbackDraft: amount in the subject', () => {
  it('finds a quoted amount that is only in the subject', () => {
    const req = fallbackRequest(view({ subject: 'Lunch $12.50', text: 'with coworkers' }), undefined, ctx);
    const draft = fallbackDraft({ ...full, amountText: '$12.50' }, req);
    expect(draft?.operations[0]).toMatchObject({ row: { priceCents: 1250 } });
  });
});

describe('fallbackDraft', () => {
  const req = (over: Partial<FallbackRequest> = {}): FallbackRequest => ({
    ...fallbackRequest(view(), undefined, ctx),
    ...over,
  });

  it('makes no suggestion for a non-budget email', () => {
    expect(fallbackDraft({ relevant: false, confidence: 0.9 }, req())).toBeUndefined();
  });

  it("turns the owner's note into an append, flagged for review, with capped confidence", () => {
    const draft = fallbackDraft(full, req());
    expect(draft?.kind).toBe('fallback');
    expect(draft?.operations).toEqual([
      {
        type: 'append',
        tabKey: 'spending',
        row: {
          date: '2026-11-20',
          description: 'Groceries at Whole Foods',
          category: 'Groceries',
          period: 'Whole Foods',
          method: 'Cash',
          priceCents: 1500,
        },
      },
    ]);
    expect(draft?.draftRow).toBeUndefined();
    expect(draft?.warnings.map((w) => w.code)).toEqual(['needs_review']);
    expect(draft?.confidence).toBe(0.5);
  });

  it('keeps a partial draft when the quoted amount is not in the text', () => {
    const draft = fallbackDraft({ ...full, amountText: '$16.00' }, req());
    expect(draft?.operations).toEqual([]);
    expect(draft?.draftRow).toMatchObject({ tabKey: 'spending', date: '2026-11-20', method: 'Cash' });
    expect(draft?.draftRow).not.toHaveProperty('priceCents');
    expect(draft?.warnings.map((w) => w.message)).toContain(
      'the amount the AI found is not in the email text: enter it',
    );
  });

  it('drops implausible dates and asks for missing tab, method and amount', () => {
    const draft = fallbackDraft(
      {
        relevant: true,
        description: 'Groceries at Whole Foods',
        category: 'Groceries',
        period: 'Whole Foods',
        date: '2026-01-01',
        confidence: 0.9,
      },
      req(),
    );
    expect(draft?.operations).toEqual([]);
    expect(draft?.draftRow).toEqual({
      description: 'Groceries at Whole Foods',
      category: 'Groceries',
      period: 'Whole Foods',
    });
    expect(draft?.warnings).toHaveLength(5);
    expect(fallbackDraft({ ...full, date: '2026-11-22' }, req())?.operations).toEqual([]);
    expect(fallbackDraft({ ...full, date: '2026-11-21' }, req())?.operations).toHaveLength(1);
  });

  it('takes only judgment fields for a known sender, whatever facts the AI returns (rule 4)', () => {
    const draft = fallbackDraft(full, req({ mode: 'judgment_only', parserId: 'wellsfargo-card' }));
    expect(draft?.operations).toEqual([]);
    expect(draft?.draftRow).toEqual({
      description: 'Groceries at Whole Foods',
      category: 'Groceries',
      period: 'Whole Foods',
    });
    expect(draft?.warnings[0]?.message).toContain('wellsfargo-card parser');
  });
});

describe('newCategoryWarnings', () => {
  const op = (tabKey: 'spending' | 'partner_spending', category: string) => ({
    type: 'append' as const,
    tabKey,
    row: { date: '2026-11-20', description: 'd', category, method: 'm', priceCents: 1 },
  });

  it('flags categories the tab has not used, ignoring case and spacing', () => {
    const vocab = { spending: ['Groceries', 'Food'] };
    expect(newCategoryWarnings([op('spending', ' groceries ')], undefined, vocab)).toEqual([]);
    expect(newCategoryWarnings([op('spending', 'Gifts')], undefined, vocab)).toEqual([
      { code: 'new_category', opIndex: 0, message: "this category isn't in the tab's Category list" },
    ]);
  });

  it('skips tabs with unknown or empty vocabularies', () => {
    expect(newCategoryWarnings([op('partner_spending', 'Gifts')], undefined, { spending: ['Food'] })).toEqual([]);
    expect(newCategoryWarnings([op('spending', 'Gifts')], undefined, { spending: [] })).toEqual([]);
  });

  it('never flags the placeholder category (AI off or failed): it is obviously to be filled in', () => {
    const vocab = { spending: ['Food'], partner_spending: ['Gifts'] };
    expect(newCategoryWarnings([op('spending', 'Uncategorized')], undefined, vocab)).toEqual([]);
    expect(newCategoryWarnings([], { description: 'd', category: ' uncategorized ' }, vocab)).toEqual([]);
  });

  it('checks a draft row against its tab, or against both tabs when it has none', () => {
    const vocab = { spending: ['Food'], partner_spending: ['Gifts'] };
    expect(newCategoryWarnings([], { description: 'd', category: 'Gifts' }, vocab)).toEqual([]);
    expect(newCategoryWarnings([], { description: 'd', category: 'Gifts', tabKey: 'spending' }, vocab)).toHaveLength(1);
    expect(newCategoryWarnings([], { description: 'd', category: 'Travel' }, vocab)).toHaveLength(1);
  });
});

describe('placeholderEnrichment', () => {
  it('uses the merchant text or the Venmo note, with category Uncategorized', () => {
    const base = { tabKey: 'spending' as const, amountCents: 100, date: '2026-11-20' };
    expect(placeholderEnrichment({ ...base, source: 'card', issuer: 'bofa', merchantRaw: ' SQ  *CAFE ' })).toEqual({
      description: 'SQ *CAFE',
      category: 'Uncategorized',
      confidence: 0,
    });
    const venmo = { ...base, source: 'venmo' as const, direction: 'paid' as const, counterparty: 'friend' as const };
    expect(placeholderEnrichment({ ...venmo, note: '' }).description).toBe('Venmo');
  });
});
