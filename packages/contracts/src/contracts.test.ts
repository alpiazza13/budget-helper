import { describe, expect, it } from 'vitest';
import {
  ApiError,
  CalcioRow,
  Cents,
  isCalendarDate,
  LocalDate,
  Operation,
  OpStatus,
  SheetCalcioRow,
  SheetSpendingRow,
  SpendingRow,
  Suggestion,
  Ulid,
} from './index.js';

const spendingRow = {
  date: '2026-11-20',
  description: 'Dinner',
  category: 'Restaurants',
  method: 'Credit Card',
  priceCents: 4250,
};
const calcioRow = { date: '2026-11-10', durationMinutes: 45, location: 'Pier 40', priceCents: 0, notes: 'tied 1-1' };

describe('LocalDate', () => {
  it.each(['2026-11-20', '2024-02-29', '2000-02-29', '2026-12-31', '2026-01-01'])('accepts %s', (d) => {
    expect(LocalDate.safeParse(d).success).toBe(true);
  });
  it.each([
    '2026-02-29', // not a leap year
    '1900-02-29', // century, not a leap year
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-11-00',
    '2026-1-5',
    '11/20/2026',
    '2026-11-20T00:00:00Z',
    ' 2026-11-20',
    '',
  ])('rejects %j', (d) => {
    expect(LocalDate.safeParse(d).success).toBe(false);
  });
  it('isCalendarDate rejects non-integers', () => {
    expect(isCalendarDate(2026, 1.5, 1)).toBe(false);
  });
});

describe('Cents', () => {
  it('accepts integers, including negative and zero', () => {
    for (const n of [0, 1, -500, 123456789]) expect(Cents.safeParse(n).success).toBe(true);
  });
  it('rejects fractions and unsafe integers', () => {
    for (const n of [12.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity]) {
      expect(Cents.safeParse(n).success).toBe(false);
    }
  });
});

describe('Ulid', () => {
  it('accepts a ULID and rejects lowercase / ambiguous letters', () => {
    expect(Ulid.safeParse('01JD5Z8XK3M4N5P6Q7R8S9T0VW').success).toBe(true);
    expect(Ulid.safeParse('01jd5z8xk3m4n5p6q7r8s9t0vw').success).toBe(false);
    expect(Ulid.safeParse('01JD5Z8XK3M4N5P6Q7R8S9T0VI').success).toBe(false);
  });
});

describe('SpendingRow (strict, for writes) vs SheetSpendingRow (lenient, for reads)', () => {
  it('trims text and turns a blank period into undefined', () => {
    const row = SpendingRow.parse({ ...spendingRow, description: '  Dinner ', period: '  ' });
    expect(row.description).toBe('Dinner');
    expect(row.period).toBeUndefined();
  });
  it('keeps a non-blank period', () => {
    expect(SpendingRow.parse({ ...spendingRow, period: 'Week of 11/16' }).period).toBe('Week of 11/16');
  });
  it('requires category and method when writing', () => {
    expect(SpendingRow.safeParse({ ...spendingRow, category: '' }).success).toBe(false);
    expect(SpendingRow.safeParse({ ...spendingRow, method: '   ' }).success).toBe(false);
  });
  it('allows blank category and method when reading the sheet', () => {
    expect(SheetSpendingRow.safeParse({ ...spendingRow, category: '', method: '' }).success).toBe(true);
  });
  it('requires description, a valid date and integer cents in both', () => {
    for (const schema of [SpendingRow, SheetSpendingRow]) {
      expect(schema.safeParse({ ...spendingRow, description: ' ' }).success).toBe(false);
      expect(schema.safeParse({ ...spendingRow, date: '2026-02-30' }).success).toBe(false);
      expect(schema.safeParse({ ...spendingRow, priceCents: 42.5 }).success).toBe(false);
    }
  });
  it('rejects unknown keys', () => {
    expect(SpendingRow.safeParse({ ...spendingRow, parentCategory: 'Food' }).success).toBe(false);
  });
});

describe('CalcioRow vs SheetCalcioRow', () => {
  it('calcio notes may be up to 5,000 characters (owner decision, Stage 5c)', () => {
    expect(CalcioRow.safeParse({ ...calcioRow, notes: 'x'.repeat(5000) }).success).toBe(true);
    expect(CalcioRow.safeParse({ ...calcioRow, notes: 'x'.repeat(5001) }).success).toBe(false);
  });

  it('accepts empty notes and requires location only when writing', () => {
    expect(CalcioRow.safeParse({ ...calcioRow, notes: '' }).success).toBe(true);
    expect(CalcioRow.safeParse({ ...calcioRow, location: '' }).success).toBe(false);
    expect(SheetCalcioRow.safeParse({ ...calcioRow, location: '' }).success).toBe(true);
  });
  it('requires a whole, non-negative duration', () => {
    expect(CalcioRow.safeParse({ ...calcioRow, durationMinutes: -1 }).success).toBe(false);
    expect(CalcioRow.safeParse({ ...calcioRow, durationMinutes: 45.5 }).success).toBe(false);
  });
});

describe('Operation', () => {
  const adjust = {
    type: 'adjust',
    tabKey: 'spending',
    rowRef: { rowNumber: 120, expected: { date: '2026-11-03', description: 'Dinner', priceCents: 8000 } },
    deltaCents: -4000,
  };

  it('accepts appends whose row matches the tab', () => {
    expect(Operation.safeParse({ type: 'append', tabKey: 'spending', row: spendingRow }).success).toBe(true);
    expect(Operation.safeParse({ type: 'append', tabKey: 'partner_spending', row: spendingRow }).success).toBe(true);
    expect(Operation.safeParse({ type: 'append', tabKey: 'calcio', row: calcioRow }).success).toBe(true);
  });
  it('rejects appends whose row does not match the tab', () => {
    expect(Operation.safeParse({ type: 'append', tabKey: 'calcio', row: spendingRow }).success).toBe(false);
    expect(Operation.safeParse({ type: 'append', tabKey: 'spending', row: calcioRow }).success).toBe(false);
    expect(Operation.safeParse({ type: 'append', tabKey: 'other', row: spendingRow }).success).toBe(false);
  });
  it('accepts an adjust on a spending-style tab', () => {
    expect(Operation.safeParse(adjust).success).toBe(true);
  });
  it('accepts an adjust whose row has not been picked yet', () => {
    expect(Operation.safeParse({ ...adjust, rowRef: undefined }).success).toBe(true);
    expect(Operation.safeParse({ type: 'adjust', tabKey: 'spending', deltaCents: -4000 }).success).toBe(true);
  });
  it('rejects adjusts on calcio, on the header row, or by zero', () => {
    expect(Operation.safeParse({ ...adjust, tabKey: 'calcio' }).success).toBe(false);
    expect(Operation.safeParse({ ...adjust, rowRef: { ...adjust.rowRef, rowNumber: 1 } }).success).toBe(false);
    expect(Operation.safeParse({ ...adjust, deltaCents: 0 }).success).toBe(false);
  });
});

describe('OpStatus', () => {
  it('validates state and row number', () => {
    expect(OpStatus.safeParse({ index: 0, state: 'done', rowNumber: 2 }).success).toBe(true);
    expect(OpStatus.safeParse({ index: 0, state: 'finished' }).success).toBe(false);
    expect(OpStatus.safeParse({ index: 0, state: 'writing', rowNumber: 1 }).success).toBe(false);
  });
});

describe('Suggestion', () => {
  const suggestion = {
    id: '01JD5Z8XK3M4N5P6Q7R8S9T0VW',
    kind: 'purchase',
    status: 'pending',
    version: 0,
    sourceMessageIds: ['msg-1'],
    aiOperations: [{ type: 'append', tabKey: 'spending', row: spendingRow }],
    operations: [{ type: 'append', tabKey: 'spending', row: spendingRow }],
    opStatus: [{ index: 0, state: 'todo' }],
    warnings: [{ code: 'new_category', opIndex: 0 }],
    confidence: 0.8,
    rulesVersion: 3,
    modelId: 'fake',
    parsedEvent: {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      last4: '1111',
      amountCents: 2345,
      merchantRaw: 'JOES PIZZA',
      date: '2026-11-20',
    },
    createdAt: '2026-11-21T03:30:00.000Z',
    updatedAt: '2026-11-21T03:30:00.000Z',
  };

  it('accepts a valid suggestion', () => {
    expect(Suggestion.safeParse(suggestion).success).toBe(true);
  });
  it('allows no operations (nothing preselected) but requires a source message', () => {
    expect(Suggestion.safeParse({ ...suggestion, aiOperations: [], operations: [], opStatus: [] }).success).toBe(true);
    expect(Suggestion.safeParse({ ...suggestion, sourceMessageIds: [] }).success).toBe(false);
  });
  it('types parsedEvent and allows it to be absent (fallback suggestions)', () => {
    expect(Suggestion.safeParse({ ...suggestion, kind: 'fallback', parsedEvent: undefined }).success).toBe(true);
    expect(Suggestion.safeParse({ ...suggestion, parsedEvent: { kind: 'card_purchase' } }).success).toBe(false);
  });
  it('rejects unknown statuses, warning codes and out-of-range confidence', () => {
    expect(Suggestion.safeParse({ ...suggestion, status: 'approved' }).success).toBe(false);
    expect(Suggestion.safeParse({ ...suggestion, warnings: [{ code: 'oops' }] }).success).toBe(false);
    expect(Suggestion.safeParse({ ...suggestion, confidence: 1.2 }).success).toBe(false);
  });
});

describe('ApiError', () => {
  it('accepts the shared error shape', () => {
    expect(ApiError.safeParse({ error: { code: 'version_conflict', message: 'stale' } }).success).toBe(true);
    expect(ApiError.safeParse({ error: { code: 'row_moved', message: 'x', details: { rowNumber: 5 } } }).success).toBe(
      true,
    );
  });
  it('rejects unknown codes and other shapes', () => {
    expect(ApiError.safeParse({ error: { code: 'teapot', message: 'x' } }).success).toBe(false);
    expect(ApiError.safeParse({ code: 'forbidden', message: 'x' }).success).toBe(false);
  });
});
