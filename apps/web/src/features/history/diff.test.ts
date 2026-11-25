import { describe, expect, it } from 'vitest';
import { purchaseOp, purchaseRow, reimbursementOp, suggestion } from '../../test/factories';
import { changes } from './diff';

describe('changes', () => {
  it('lists the edited fields in display form', () => {
    const before = suggestion();
    const after = suggestion({
      operations: [{ ...purchaseOp, row: { ...purchaseRow, priceCents: 3850, category: 'Dining', period: 'Nov' } }],
    });
    expect(changes(before, after)).toEqual([
      'Category: Groceries → Dining',
      'Price: $42.17 → $38.50',
      'Period: (blank) → Nov',
    ]);
  });

  it('names the row when there are several, and tab moves, picked rows and added rows', () => {
    const before = suggestion({ operations: [reimbursementOp] });
    const after = suggestion({
      operations: [
        {
          ...reimbursementOp,
          rowRef: { rowNumber: 12, expected: { date: '2026-11-18', description: 'Dinner', priceCents: 6000 } },
        },
        { ...purchaseOp, tabKey: 'partner_spending' },
      ],
    });
    expect(changes(before, after)).toEqual(['Row 1: Row: (blank) → 12', 'Row 2: added']);
  });

  it('is empty when nothing changed or a snapshot has an unknown shape', () => {
    expect(changes(suggestion(), suggestion())).toEqual([]);
    expect(changes({ operations: 'x' }, suggestion())).toEqual([]);
    expect(changes(undefined, undefined)).toEqual([]);
  });
});
