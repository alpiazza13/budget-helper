import type { DraftRow, Operation } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import {
  GROCERY_NO_STORE_MESSAGE,
  GROCERY_UNTRACKED_MESSAGE,
  cleanStoreList,
  groceryStoreWarnings,
  hasGroceriesRow,
  isGroceries,
  isGroceriesWithoutPeriod,
} from './grocery-stores.js';
import { publishProblems } from './publish.js';

const STORES = ['corner grocer', "market & co's"];

const append = (description: string, period?: string, tabKey: 'spending' | 'partner_spending' = 'spending') =>
  ({
    type: 'append',
    tabKey,
    row: {
      date: '2026-11-20',
      description,
      category: 'Groceries',
      method: 'Card A',
      priceCents: 4217,
      ...(period === undefined ? {} : { period }),
    },
  }) satisfies Operation;

const calcio: Operation = {
  type: 'append',
  tabKey: 'calcio',
  row: { date: '2026-11-20', durationMinutes: 45, location: 'Field A', priceCents: 0, notes: 'groceries' },
};

describe('isGroceries', () => {
  it('is exactly "groceries", surrounding spaces aside (owner decision D1)', () => {
    expect(isGroceries('groceries')).toBe(true);
    expect(isGroceries('  groceries ')).toBe(true);
    expect(isGroceries('Groceries')).toBe(false);
    expect(isGroceries('groceries at corner grocer')).toBe(false);
    expect(isGroceries(undefined)).toBe(false);
  });

  it('a groceries row without a Period: blank or only spaces', () => {
    expect(isGroceriesWithoutPeriod({ description: 'groceries' })).toBe(true);
    expect(isGroceriesWithoutPeriod({ description: 'groceries', period: '  ' })).toBe(true);
    expect(isGroceriesWithoutPeriod({ description: 'groceries', period: 'corner grocer' })).toBe(false);
    expect(isGroceriesWithoutPeriod({ description: 'Groceries' })).toBe(false);
  });
});

describe('cleanStoreList', () => {
  it('trims names, drops blanks, repeats and non-text, keeps the order', () => {
    expect(cleanStoreList(['b store', ' a store ', '', '  ', 'b store', 3, null, 'c'])).toEqual([
      'b store',
      'a store',
      'c',
    ]);
  });
});

describe('groceryStoreWarnings', () => {
  it('flags a store not exactly in the list: case, inner spaces and punctuation count', () => {
    const ops = [
      append('groceries', 'corner grocer'),
      append('groceries', 'Corner Grocer'),
      append('groceries', 'corner  grocer'),
      append('groceries', 'market & co’s'), // curly apostrophe
      append('groceries', "market & co's", 'partner_spending'),
    ];
    expect(groceryStoreWarnings(ops, undefined, STORES)).toEqual([
      { code: 'grocery_store', opIndex: 1, message: GROCERY_UNTRACKED_MESSAGE },
      { code: 'grocery_store', opIndex: 2, message: GROCERY_UNTRACKED_MESSAGE },
      { code: 'grocery_store', opIndex: 3, message: GROCERY_UNTRACKED_MESSAGE },
    ]);
  });

  it('flags a blank Period whether or not the list is known', () => {
    const expected = [{ code: 'grocery_store', opIndex: 0, message: GROCERY_NO_STORE_MESSAGE }];
    expect(groceryStoreWarnings([append('groceries')], undefined, STORES)).toEqual(expected);
    expect(groceryStoreWarnings([append('groceries')], undefined, undefined)).toEqual(expected);
  });

  it('says nothing about a store when the list is unknown or empty', () => {
    expect(groceryStoreWarnings([append('groceries', 'Somewhere')], undefined, undefined)).toEqual([]);
    expect(groceryStoreWarnings([append('groceries', 'Somewhere')], undefined, [])).toEqual([]);
  });

  it('only looks at spending appends described exactly "groceries"', () => {
    expect(groceryStoreWarnings([append('Groceries'), append('dinner'), calcio], undefined, STORES)).toEqual([]);
  });

  it('checks a fallback draft row too, without an opIndex', () => {
    const draft: DraftRow = { description: 'groceries', period: 'Elsewhere' };
    expect(groceryStoreWarnings([], draft, STORES)).toEqual([
      { code: 'grocery_store', message: GROCERY_UNTRACKED_MESSAGE },
    ]);
    expect(groceryStoreWarnings([], { description: 'groceries' }, STORES)).toEqual([
      { code: 'grocery_store', message: GROCERY_NO_STORE_MESSAGE },
    ]);
  });

  it('hasGroceriesRow: only then is the list worth reading', () => {
    expect(hasGroceriesRow([append('dinner'), calcio], undefined)).toBe(false);
    expect(hasGroceriesRow([append('dinner'), append('groceries', 'x')], undefined)).toBe(true);
    expect(hasGroceriesRow([], { description: 'groceries' })).toBe(true);
  });
});

describe('publishProblems: a groceries row needs a Period (owner decision)', () => {
  it('refuses it when approving', () => {
    expect(publishProblems([append('dinner'), append('groceries')], { approve: true })).toEqual([
      { code: 'groceries_without_period', opIndex: 1 },
    ]);
    expect(publishProblems([append('groceries', 'Anywhere')], { approve: true })).toEqual([]);
  });

  it('not on a retry, so a publish that wrote some rows can finish', () => {
    expect(publishProblems([append('groceries')])).toEqual([]);
  });
});
