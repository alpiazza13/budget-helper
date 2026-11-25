import type { DropdownLists } from '@budget-helper/app-services';
import { describe, expect, it } from 'vitest';
import { tabListsReport } from './sheets-lists.js';

const routes = {
  'wellsfargo:1111': { tab: 'spending' as const, method: 'Card A' },
  'bofa:*': { tab: 'partner_spending' as const, method: 'Card B' },
};
const sheetsWith = (lists: DropdownLists, recent: string[] = []) => ({
  readDropdownLists: () => Promise.resolve(lists),
  readCategoryVocab: () => Promise.resolve(recent),
});

describe('tabListsReport', () => {
  it('prints sources and counts only, never an option', async () => {
    const lines = await tabListsReport(
      sheetsWith({
        category: { ok: true, options: ['Groceries', '3rd Party', 'Dining'] },
        method: { ok: true, options: ['Card A', 'Cash'] },
      }),
      'spending',
      routes,
    );
    expect(lines).toEqual([
      'spending:',
      '  Category  dropdown, 3 options, 1 would get the apostrophe',
      '  Method    dropdown, 2 options, 0 would get the apostrophe',
      '  1 of 2 CARD_ROUTES methods (incl. Venmo) for this tab are not in the Method dropdown',
    ]);
    expect(lines.join('\n')).not.toMatch(/Groceries|Cash|Card A/);
  });

  it('names the fallback and its reason code', async () => {
    const lines = await tabListsReport(
      sheetsWith({ category: { ok: false, reason: 'rule_type' }, method: { ok: false, reason: 'no_table' } }, ['Food']),
      'partner_spending',
      routes,
    );
    expect(lines).toEqual([
      'partner_spending:',
      '  Category  recent_rows (no dropdown: rule_type), 1 options, 0 would get the apostrophe',
      '  Method    card_routes (no dropdown: no_table), 2 options, 0 would get the apostrophe',
    ]);
  });
});
