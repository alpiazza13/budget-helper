/**
 * Grocery stores (issue #43): a spending row whose Description is exactly `groceries` must name the store in Period,
 * and the store should be one of the "Grocery stores tracked" tab's names, matched exactly (case, spaces inside and
 * punctuation all count: `trader joe's` is not `Trader Joe's`, nor `trader joe’s` with a curly apostrophe). Pure.
 *
 * - `groceryStoreWarnings`: sync's `grocery_store` warning on what the AI proposed (blank Period, or a store not in
 *   the list). Nothing is changed: unlike categories, a near match is not snapped (owner decision).
 * - `isGroceriesWithoutPeriod`: approving refuses such a row (`publishProblems`, owner decision); the editor says so too.
 */
import { isSpendingAppend, type DraftRow, type Operation, type Warning } from '@budget-helper/contracts';

/** The Description that marks a groceries row, compared exactly (after the trim every written text cell gets). */
export const GROCERIES_DESCRIPTION = 'groceries';

export const GROCERY_NO_STORE_MESSAGE = 'no store in Period: a groceries row needs one';
export const GROCERY_UNTRACKED_MESSAGE = "this store isn't in Grocery stores tracked";

/** True for a Description of exactly `groceries` (surrounding spaces aside: written text cells are trimmed). */
export function isGroceries(description: string | undefined): boolean {
  return description?.trim() === GROCERIES_DESCRIPTION;
}

const blank = (period: string | undefined) => period === undefined || period.trim() === '';

/** A spending row to write whose Description is `groceries` and whose Period is blank. */
export function isGroceriesWithoutPeriod(row: { description: string; period?: string | undefined }): boolean {
  return isGroceries(row.description) && blank(row.period);
}

/**
 * The store list as the app uses it: each name trimmed (the app trims every text cell it writes, so a stray space in
 * the sheet would otherwise never match), blanks and repeats dropped, the sheet's order kept.
 */
export function cleanStoreList(values: readonly unknown[]): string[] {
  const names = values.flatMap((v) => (typeof v === 'string' && v.trim() !== '' ? [v.trim()] : []));
  return [...new Set(names)];
}

function warningFor(period: string | undefined, stores: readonly string[] | undefined): string | undefined {
  if (blank(period)) return GROCERY_NO_STORE_MESSAGE;
  // An unknown or empty list (tab not configured or unreadable) can't say a store is untracked.
  if (stores === undefined || stores.length === 0) return undefined;
  return stores.includes((period ?? '').trim()) ? undefined : GROCERY_UNTRACKED_MESSAGE;
}

/**
 * One `grocery_store` warning per spending append (and for the draft row) whose Description is `groceries` and whose
 * Period is blank, or isn't exactly one of `stores` (when the list is known and not empty).
 */
export function groceryStoreWarnings(
  operations: readonly Operation[],
  draftRow: DraftRow | undefined,
  stores: readonly string[] | undefined,
): Warning[] {
  const warnings: Warning[] = [];
  operations.forEach((op, opIndex) => {
    if (!isSpendingAppend(op) || !isGroceries(op.row.description)) return;
    const message = warningFor(op.row.period, stores);
    if (message !== undefined) warnings.push({ code: 'grocery_store', opIndex, message });
  });
  if (isGroceries(draftRow?.description)) {
    const message = warningFor(draftRow?.period, stores);
    if (message !== undefined) warnings.push({ code: 'grocery_store', message });
  }
  return warnings;
}

/** True when a draft (or an append) has a `groceries` row: only then is the store list worth reading. */
export function hasGroceriesRow(operations: readonly Operation[], draftRow: DraftRow | undefined): boolean {
  return (
    operations.some((op) => isSpendingAppend(op) && isGroceries(op.row.description)) ||
    isGroceries(draftRow?.description)
  );
}
