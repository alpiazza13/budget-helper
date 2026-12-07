import { describe, expect, it } from 'vitest';
import { DEFAULT_TAB_LABELS, tabLabels } from '../../format';
import { purchaseOp, purchaseRow, reimbursementOp, suggestion } from '../../test/factories';
import { changes } from './diff';

describe('changes', () => {
  it('lists the edited fields in display form', () => {
    const before = suggestion();
    const after = suggestion({
      operations: [{ ...purchaseOp, row: { ...purchaseRow, priceCents: 3850, category: 'Dining', period: 'Nov' } }],
    });
    expect(changes(before, after, DEFAULT_TAB_LABELS)).toEqual([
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
    expect(changes(before, after, DEFAULT_TAB_LABELS)).toEqual(['Row 1: Row: (blank) → 12', 'Row 2: added']);
  });

  it('names a tab move with the configured partner tab label', () => {
    const after = suggestion({ operations: [{ ...purchaseOp, tabKey: 'partner_spending' }] });
    expect(changes(suggestion(), after, tabLabels('Partner Name spending'))).toEqual([
      'Tab: Spending → Partner Name spending',
    ]);
    expect(changes(suggestion(), after, DEFAULT_TAB_LABELS)).toEqual(['Tab: Spending → Partner spending']);
  });

  it('lists an MFA row’s fields, naming owes columns by letter (the headers name people; issue #40)', () => {
    const mfa = (owesCents: [number | null, number | null, number | null], whoPaid = 'First Last') =>
      suggestion({
        operations: [
          {
            type: 'append',
            tabKey: 'mfa_money',
            row: { item: 'Dinner', date: '2026-11-20', priceCents: 9000, whoPaid, owesCents },
          },
        ],
      });
    expect(changes(mfa([null, null, null]), mfa([3000, 3000, null], 'Friend One'), DEFAULT_TAB_LABELS)).toEqual([
      'Who Paid: First Last → Friend One',
      'Owes (column E): (blank) → $30.00',
      'Owes (column F): (blank) → $30.00',
    ]);
    expect(changes(suggestion(), mfa([null, null, null]), DEFAULT_TAB_LABELS)).toEqual([
      'Tab: Spending → MFA money',
      'Item: (blank) → Dinner',
      'Description: Corner Grocer → (blank)',
      'Who Paid: (blank) → First Last',
      'Category: Groceries → (blank)',
      'Method: Card A → (blank)',
      'Price: $42.17 → $90.00',
    ]);
  });

  it('is empty when nothing changed or a snapshot has an unknown shape', () => {
    expect(changes(suggestion(), suggestion(), DEFAULT_TAB_LABELS)).toEqual([]);
    expect(changes({ operations: 'x' }, suggestion(), DEFAULT_TAB_LABELS)).toEqual([]);
    expect(changes(undefined, undefined, DEFAULT_TAB_LABELS)).toEqual([]);
  });
});
