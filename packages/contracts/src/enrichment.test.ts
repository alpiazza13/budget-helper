import { describe, expect, it } from 'vitest';
import { CalcioExtraction, PurchaseEnrichment, SyncCursor } from './index.js';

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
  const base = { date: '2026-11-08', durationMinutes: 45, teamOrEvent: 'elders', notes: 'won 3-1', confidence: 0.7 };
  it('accepts a full extraction, with or without a venue guess', () => {
    expect(CalcioExtraction.safeParse(base).success).toBe(true);
    expect(CalcioExtraction.safeParse({ ...base, venueGuess: 'Park' }).success).toBe(true);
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
