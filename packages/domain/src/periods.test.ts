import type { SheetSpendingRow } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { recentPeriods } from './periods.js';

const row = (date: string, period?: string): SheetSpendingRow => ({
  date,
  description: 'Sample',
  category: '',
  method: '',
  priceCents: 0,
  ...(period === undefined ? {} : { period }),
});

describe('recentPeriods', () => {
  it('returns distinct nonblank values from the past year, most recently used first', () => {
    const rows = [
      row('2025-11-19', 'Too old'),
      row('2025-11-20', 'At boundary'),
      row('2026-11-19', 'November'),
      row('2026-11-20', 'December'),
      row('2026-11-20', 'November'),
      row('2026-11-21', 'Future'),
      row('2026-11-18'),
      row('2026-11-18', '  '),
    ];

    expect(recentPeriods(rows, '2026-11-20')).toEqual(['November', 'December', 'At boundary']);
  });
});
