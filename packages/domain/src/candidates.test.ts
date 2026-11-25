import type { SheetSpendingRow } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { inCandidateWindow, rankCandidates, type SheetRowAt } from './candidates.js';

const row = (rowNumber: number, date: string, description: string, priceCents: number): SheetRowAt => ({
  rowNumber,
  row: { date, description, category: 'Food', method: 'Autograph Card', priceCents } satisfies SheetSpendingRow,
});

const q = { amountCents: 3645, paymentDate: '2026-11-20', note: 'pizza dinner', partnerNames: ['Partner Name'] };

describe('inCandidateWindow', () => {
  it('keeps rows from 21 days before to the payment date with a price of at least N', () => {
    expect(inCandidateWindow({ date: '2026-10-30', priceCents: 3645 }, q)).toBe(true);
    expect(inCandidateWindow({ date: '2026-10-29', priceCents: 9000 }, q)).toBe(false);
    expect(inCandidateWindow({ date: '2026-11-21', priceCents: 9000 }, q)).toBe(false);
    expect(inCandidateWindow({ date: '2026-11-20', priceCents: 3644 }, q)).toBe(false);
  });
});

describe('rankCandidates', () => {
  it('puts the split bill whose description matches the note first', () => {
    const rows = [
      row(10, '2026-11-19', 'Groceries', 5000),
      row(11, '2026-11-14', 'Pizza Place dinner', 7289), // $72.89 split as $36.45 + $36.44
      row(12, '2026-11-20', 'Gas', 4000),
    ];
    expect(rankCandidates(rows, q).map((c) => c.rowNumber)).toEqual([11, 12, 10]);
  });

  it('prefers an exact amount over a merely close price, other things equal', () => {
    const rows = [row(5, '2026-11-18', 'Lunch', 4000), row(6, '2026-11-18', 'Lunch', 3645)];
    expect(rankCandidates(rows, { ...q, note: '' })[0]?.rowNumber).toBe(6);
  });

  it('a description naming the partner or "with" counts as a shared expense', () => {
    const rows = [row(5, '2026-11-18', 'Movie', 9000), row(6, '2026-11-18', 'Movie with Partner', 9000)];
    expect(rankCandidates(rows, { ...q, note: '' })[0]?.rowNumber).toBe(6);
    const named = [row(5, '2026-11-18', 'Movie', 9000), row(6, '2026-11-18', 'Movie partner', 9000)];
    expect(rankCandidates(named, { ...q, note: '' })[0]?.rowNumber).toBe(6);
  });

  it('matches words ignoring case, accents and punctuation', () => {
    const rows = [row(5, '2026-11-18', 'Lunch', 9000), row(6, '2026-11-10', 'CAFÉ, brunch!', 9000)];
    expect(rankCandidates(rows, { ...q, note: 'cafe brunch' })[0]?.rowNumber).toBe(6);
  });

  it('returns at most 5, and ties go to the later date then the later row', () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(2 + i, '2026-11-18', 'Lunch', 9000));
    rows.push(row(20, '2026-11-19', 'Lunch', 9000));
    const ranked = rankCandidates(rows, { ...q, note: '' });
    expect(ranked).toHaveLength(5);
    expect(ranked.map((c) => c.rowNumber)).toEqual([20, 9, 8, 7, 6]);
  });

  it('nothing in the window → no candidates', () => {
    expect(rankCandidates([row(2, '2026-09-01', 'Old dinner', 9000)], q)).toEqual([]);
  });
});
