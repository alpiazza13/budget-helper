import { describe, expect, it } from 'vitest';
import { CalcioExtraction, DraftRow, FallbackExtraction, PurchaseEnrichment, SyncCursor } from './index.js';

describe('FallbackExtraction', () => {
  const full = {
    relevant: true,
    tabKey: 'spending',
    description: 'Groceries at Whole Foods',
    category: 'Groceries',
    method: 'Cash',
    date: '2026-11-20',
    amountText: '15',
    confidence: 0.6,
  };
  it('accepts "not budget-related" and a full row', () => {
    expect(FallbackExtraction.safeParse({ relevant: false, confidence: 0.9 }).success).toBe(true);
    expect(FallbackExtraction.safeParse(full).success).toBe(true);
  });
  it('lets the fact fields be absent, but never takes an amount in cents', () => {
    const minimal = { relevant: true, description: 'Groceries', category: 'Groceries', confidence: 0.6 };
    expect(FallbackExtraction.safeParse(minimal).success).toBe(true);
    expect(FallbackExtraction.safeParse({ ...full, priceCents: 1500 }).success).toBe(false);
  });
  it('rejects row fields on a "not budget-related" answer, and a bad date', () => {
    expect(FallbackExtraction.safeParse({ relevant: false, confidence: 1, description: 'x' }).success).toBe(false);
    expect(FallbackExtraction.safeParse({ ...full, date: '2026-13-01' }).success).toBe(false);
  });
});

describe('DraftRow', () => {
  it('every field is optional (a manual prefill has only a date and maybe a price), but the object is strict', () => {
    expect(DraftRow.safeParse({ description: 'Lunch' }).success).toBe(true);
    expect(DraftRow.safeParse({ date: '2026-11-28' }).success).toBe(true);
    expect(DraftRow.safeParse({ priceCents: 4500 }).success).toBe(true);
    expect(DraftRow.safeParse({}).success).toBe(true);
    expect(DraftRow.safeParse({ date: '2026-11-28', amount: 1 }).success).toBe(false);
    expect(DraftRow.safeParse({ description: '' }).success).toBe(false);
    expect(DraftRow.parse({ description: 'Lunch', period: '' }).period).toBeUndefined();
  });
});

describe('PurchaseEnrichment', () => {
  it('requires description and category, trims, and caps text', () => {
    const ok = PurchaseEnrichment.parse({ description: ' Pizza ', category: 'Food', confidence: 0.8 });
    expect(ok.description).toBe('Pizza');
    expect(PurchaseEnrichment.safeParse({ description: '', category: 'Food', confidence: 1 }).success).toBe(false);
    expect(
      PurchaseEnrichment.safeParse({ description: 'x'.repeat(501), category: 'Food', confidence: 1 }).success,
    ).toBe(false);
  });
  it('rejects amounts or other extra fields: the AI never decides money', () => {
    expect(
      PurchaseEnrichment.safeParse({ description: 'x', category: 'y', confidence: 1, priceCents: 100 }).success,
    ).toBe(false);
  });
});

describe('CalcioExtraction', () => {
  const base = {
    date: '2026-11-08',
    durationMinutes: 45,
    teamOrEvent: 'elders',
    leadIn: '11/8, 45 minutes,',
    confidence: 0.7,
  };
  it('accepts a full extraction, with or without a venue guess or period', () => {
    expect(CalcioExtraction.safeParse(base).success).toBe(true);
    expect(CalcioExtraction.safeParse({ ...base, venueGuess: 'Park', period: 'Fall' }).success).toBe(true);
    expect(CalcioExtraction.safeParse({ ...base, leadIn: '' }).success).toBe(true);
  });
  it('never takes notes from the AI', () => {
    expect(CalcioExtraction.safeParse({ ...base, notes: 'won 3-1' }).success).toBe(false);
  });
  it('rejects impossible durations and dates', () => {
    expect(CalcioExtraction.safeParse({ ...base, durationMinutes: 24 * 60 + 1 }).success).toBe(false);
    expect(CalcioExtraction.safeParse({ ...base, date: '2026-02-30' }).success).toBe(false);
  });
});

describe('SyncCursor', () => {
  it('may hold only a starting point (sync:init --since)', () => {
    expect(SyncCursor.safeParse({ startFrom: '2026-11-01T04:00:00.000Z' }).success).toBe(true);
    expect(SyncCursor.safeParse({ startFrom: '2026-11-01' }).success).toBe(false);
  });
});
