import type { Operation } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { NEW_CATEGORY_MESSAGE, newCategoryWarnings, snapToOptions, type TabOptions } from './categories.js';

const append = (
  category: string,
  method = 'Card A',
  tabKey: 'spending' | 'partner_spending' = 'spending',
): Operation => ({
  type: 'append',
  tabKey,
  row: { date: '2026-11-20', description: 'Corner Grocer', category, method, priceCents: 1234 },
});
const options: TabOptions = {
  spending: { categories: ['Groceries', 'Dining Out'], methods: ['Card A', 'CASH'] },
  partner_spending: { categories: ['Gifts'], methods: ['Card B'] },
};

describe('snapToOptions', () => {
  it("gives a category that differs only in case or spaces the option's spelling, and changes nothing else", () => {
    const op = append(' dining out ');
    const { operations } = snapToOptions([op], undefined, options, { methods: false });
    expect(operations).toEqual([{ ...op, row: { ...(op.type === 'append' ? op.row : {}), category: 'Dining Out' } }]);
  });

  it('leaves exact matches, unknown values, other tabs and adjusts alone', () => {
    const ops: Operation[] = [
      append('Groceries'),
      append('Groceries Store'),
      append('groceries', 'Card B', 'partner_spending'),
      { type: 'adjust', tabKey: 'spending', deltaCents: -500 },
      {
        type: 'append',
        tabKey: 'calcio',
        row: { date: '2026-11-20', durationMinutes: 45, location: 'groceries', priceCents: 0, notes: '' },
      },
    ];
    expect(snapToOptions(ops, undefined, options, { methods: true }).operations).toEqual(ops);
  });

  it('snaps methods only when asked (the fallback), never for routed methods', () => {
    const op = append('Groceries', 'cash');
    expect(snapToOptions([op], undefined, options, { methods: false }).operations[0]).toEqual(op);
    expect(snapToOptions([op], undefined, options, { methods: true }).operations[0]).toMatchObject({
      row: { method: 'CASH' },
    });
  });

  it('does nothing when two options match ignoring case, or the tab has no list', () => {
    const twin: TabOptions = { spending: { categories: ['Gifts', 'GIFTS'] } };
    expect(snapToOptions([append('gifts')], undefined, twin, { methods: false }).operations[0]).toEqual(
      append('gifts'),
    );
    expect(snapToOptions([append('groceries')], undefined, {}, { methods: true }).operations[0]).toEqual(
      append('groceries'),
    );
  });

  it("snaps a draft row against its tab, or both tabs' options when it has none", () => {
    expect(
      snapToOptions(
        [],
        { tabKey: 'partner_spending', description: 'x', category: 'gifts', method: 'card b', period: '' },
        options,
        {
          methods: true,
        },
      ).draftRow,
    ).toMatchObject({ category: 'Gifts', method: 'Card B' });
    expect(
      snapToOptions([], { description: 'x', category: 'GIFTS', period: '' }, options, { methods: true }).draftRow,
    ).toEqual({ description: 'x', category: 'Gifts', period: '' });
    expect(snapToOptions([], undefined, options, { methods: true }).draftRow).toBeUndefined();
  });
});

describe('newCategoryWarnings', () => {
  it('does not flag a case-only twin of an option (known edge: the editor still asks to re-pick it)', () => {
    // Options `Gifts` and `GIFTS`: snapToOptions won't choose between them, and new_category ignores case.
    expect(newCategoryWarnings([append('gifts')], undefined, { spending: ['Gifts', 'GIFTS'] })).toEqual([]);
  });

  it("flags a category that isn't in the tab's list, ignoring case", () => {
    const vocab = { spending: ['Groceries'] };
    expect(newCategoryWarnings([append('Travel'), append('groceries')], undefined, vocab)).toEqual([
      { code: 'new_category', opIndex: 0, message: NEW_CATEGORY_MESSAGE },
    ]);
  });
});
