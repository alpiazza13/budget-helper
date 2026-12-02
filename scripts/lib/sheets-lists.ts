/**
 * `pnpm sheets:lists`: a read-only, value-free report of each spending tab's Category and Method lists as the app
 * reads them (`readTabLists`: the Table dropdowns, else recent rows / CARD_ROUTES). Prints only sources, reason
 * codes and counts, never an option, so it can run against the real sheet (Stage 8 step 2).
 */
import { readTabLists, routeMethods, type TabListsSheets } from '@budget-helper/app-services';
import type { SpendingTabKey } from '@budget-helper/contracts';
import { textCell, type CardRoutes } from '@budget-helper/domain';

export const SPENDING_TABS: readonly SpendingTabKey[] = ['spending', 'partner_spending'];

/** One tab's report lines. */
export async function tabListsReport(
  sheets: TabListsSheets,
  tab: SpendingTabKey,
  cardRoutes: CardRoutes,
): Promise<string[]> {
  const reasons: Partial<Record<'category' | 'method', string>> = {};
  const lists = await readTabLists(sheets, tab, cardRoutes, (column, reason) => {
    reasons[column] = reason;
  });
  // An option `textCell` would prefix gets the forced-text apostrophe and loses its chip (DESIGN §10).
  const quoted = (options: readonly string[]) => options.filter((o) => textCell(o) !== o).length;
  const source = (s: string, column: 'category' | 'method') =>
    reasons[column] === undefined ? s : `${s} (no dropdown: ${reasons[column]})`;
  const lines = [
    `${tab}:`,
    `  Category  ${source(lists.categorySource, 'category')}, ${lists.categories.length} options, ${quoted(lists.categories)} would get the apostrophe`,
    `  Method    ${source(lists.methodSource, 'method')}, ${lists.methods.length} options, ${quoted(lists.methods)} would get the apostrophe`,
  ];
  if (lists.methodSource === 'dropdown') {
    const routed = routeMethods(cardRoutes, tab);
    const missing = routed.filter((m) => !lists.methods.includes(m)).length;
    lines.push(
      `  ${missing} of ${routed.length} CARD_ROUTES methods (incl. Venmo) for this tab are not in the Method dropdown`,
    );
  }
  return lines;
}
