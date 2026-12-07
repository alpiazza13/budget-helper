import type { AdjustOperation, Operation, RowRef, SheetSpendingRow } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { checkAdjust, pickRow, publishProblems, rowMatchesAppend, withStoredRowRefs } from './publish.js';

const rowRef: RowRef = { rowNumber: 40, expected: { date: '2026-11-14', description: 'Dinner', priceCents: 7289 } };
const adjust = (r?: RowRef): AdjustOperation => ({
  type: 'adjust',
  tabKey: 'spending',
  deltaCents: -3645,
  ...(r ? { rowRef: r } : {}),
});
const append: Operation = {
  type: 'append',
  tabKey: 'partner_spending',
  row: { date: '2026-11-20', description: 'pizza', category: 'Uncategorized', method: 'Venmo', priceCents: 3645 },
};
const sheetRow = (over: Partial<SheetSpendingRow> = {}): SheetSpendingRow => ({
  date: '2026-11-14',
  description: 'Dinner',
  category: 'Restaurants',
  method: 'Autograph Card',
  priceCents: 7289,
  ...over,
});

describe('publishProblems', () => {
  it('refuses empty operations and adjusts without a row', () => {
    expect(publishProblems([])).toEqual([{ code: 'no_operations' }]);
    expect(publishProblems([append, adjust()])).toEqual([{ code: 'adjust_without_row', opIndex: 1 }]);
    expect(publishProblems([adjust(rowRef), append])).toEqual([]);
  });
  it('refuses an adjust that would go below zero', () => {
    const big = { ...adjust(rowRef), deltaCents: -8000 };
    expect(publishProblems([big])).toEqual([{ code: 'adjust_below_zero', opIndex: 0 }]);
  });
});

describe('rowMatchesAppend', () => {
  const op = {
    type: 'append',
    tabKey: 'spending',
    row: {
      date: '2026-11-14',
      description: 'Dinner',
      category: 'Restaurants',
      method: 'Autograph Card',
      priceCents: 7289,
    },
  } as const;
  it('matches the same content, period absent on both sides', () => {
    expect(rowMatchesAppend(op, sheetRow())).toBe(true);
  });
  it('any differing field (or a period on one side only) is a different row', () => {
    expect(rowMatchesAppend(op, sheetRow({ priceCents: 7288 }))).toBe(false);
    expect(rowMatchesAppend(op, sheetRow({ period: 'Nov' }))).toBe(false);
    expect(rowMatchesAppend(op, sheetRow({ method: '' }))).toBe(false);
  });
});

describe('checkAdjust', () => {
  const op = { ...adjust(rowRef), rowRef };
  it('as snapshotted → write the new price', () => {
    expect(checkAdjust(op, sheetRow())).toEqual({ state: 'expected', newPriceCents: 3644 });
  });
  it('already reduced → applied (a retry after a lost response)', () => {
    expect(checkAdjust(op, sheetRow({ priceCents: 3644 }))).toEqual({ state: 'applied' });
  });
  it('another price, date or description → different', () => {
    expect(checkAdjust(op, sheetRow({ priceCents: 5000 }))).toEqual({ state: 'different' });
    expect(checkAdjust(op, sheetRow({ date: '2026-11-15' }))).toEqual({ state: 'different' });
    expect(checkAdjust(op, sheetRow({ description: 'Lunch' }))).toEqual({ state: 'different' });
  });
});

describe('withStoredRowRefs', () => {
  it('keeps the picked row and ignores one sent with the edit', () => {
    const forged: RowRef = { rowNumber: 99, expected: { date: '2026-11-01', description: 'X', priceCents: 1 } };
    expect(withStoredRowRefs([adjust(rowRef), append], [adjust(forged), append])).toEqual([adjust(rowRef), append]);
    expect(withStoredRowRefs([adjust()], [adjust(forged)])).toEqual([adjust()]);
  });
  it('an adjust moved to another tab or index has no row until picked', () => {
    expect(withStoredRowRefs([adjust(rowRef)], [{ ...adjust(rowRef), tabKey: 'partner_spending' }])).toEqual([
      { type: 'adjust', tabKey: 'partner_spending', deltaCents: -3645 },
    ]);
    expect(withStoredRowRefs([append, adjust(rowRef)], [adjust(rowRef)])).toEqual([adjust()]);
  });
});

describe('pickRow', () => {
  /** A reimbursement as sync built it: the stored operations are still the proposed ones. */
  const reimb = (operations: Operation[]) => ({ kind: 'reimbursement' as const, operations, aiOperations: operations });

  it('sets the snapshot from the row as read', () => {
    const r = pickRow(reimb([adjust()]), 0, 40, sheetRow());
    expect(r).toEqual({ ok: true, operations: [{ ...adjust(), rowRef }] });
  });

  it('self↔partner: copies date, description, category and period into the payer’s provisional append', () => {
    const r = pickRow(reimb([adjust(), append]), 0, 40, sheetRow({ period: 'Nov' }));
    expect(r.ok && r.operations[1]).toEqual({
      ...append,
      row: {
        date: '2026-11-14',
        description: 'Dinner',
        category: 'Restaurants',
        method: 'Venmo',
        priceCents: 3645,
        period: 'Nov',
      },
    });
  });

  it('keeps the append’s own category when the original’s is blank, and drops its period when the original has none', () => {
    const withPeriod = { ...append, row: { ...append.row, period: 'x' } } as Operation;
    const r = pickRow(reimb([adjust(), withPeriod]), 0, 40, sheetRow({ category: '' }));
    expect(r.ok && r.operations[1]).toEqual({
      ...append,
      row: { date: '2026-11-14', description: 'Dinner', category: 'Uncategorized', method: 'Venmo', priceCents: 3645 },
    });
  });

  it('refuses a non-adjust target and a row without a description', () => {
    expect(pickRow(reimb([append]), 0, 40, sheetRow())).toEqual({
      ok: false,
      code: 'not_an_adjust',
    });
    expect(pickRow(reimb([adjust()]), 3, 40, sheetRow())).toEqual({
      ok: false,
      code: 'not_an_adjust',
    });
  });

  it('never overwrites a row added in the editor (issue #39) after the proposed rows', () => {
    const added: Operation = {
      type: 'append',
      tabKey: 'partner_spending',
      row: { date: '2026-11-20', description: 'tip', category: 'Restaurants', method: 'Venmo', priceCents: 500 },
    };
    const s = {
      kind: 'reimbursement' as const,
      operations: [adjust(), append, added],
      aiOperations: [adjust(), append],
    };
    const r = pickRow(s, 0, 40, sheetRow());
    expect(r.ok && r.operations[1]).toMatchObject({ row: { description: 'Dinner', date: '2026-11-14' } });
    expect(r.ok && r.operations[2]).toEqual(added);
  });

  it('known limit: a row added where the removed provisional row was is filled like it (method and price kept)', () => {
    // The user removed the payer's provisional row and added one on the same tab: it takes the original's details.
    const added: Operation = {
      type: 'append',
      tabKey: 'partner_spending',
      row: { date: '2026-11-20', description: 'tip', category: 'Restaurants', method: 'Card C', priceCents: 500 },
    };
    const s = { kind: 'reimbursement' as const, operations: [adjust(), added], aiOperations: [adjust(), append] };
    const r = pickRow(s, 0, 40, sheetRow());
    expect(r.ok && r.operations[1]).toEqual({
      ...added,
      row: { date: '2026-11-14', description: 'Dinner', category: 'Restaurants', method: 'Card C', priceCents: 500 },
    });
    // On the adjust's own tab it is left alone.
    const sameTab = { ...added, tabKey: 'spending' } as Operation;
    const r2 = pickRow({ ...s, operations: [adjust(), sameTab] }, 0, 40, sheetRow());
    expect(r2.ok && r2.operations[1]).toEqual(sameTab);
  });
});
