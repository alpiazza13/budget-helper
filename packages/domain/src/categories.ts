/**
 * `new_category` (DESIGN §6): a proposed category that isn't in the tab's Category list (the options of the column's
 * Table dropdown, or the distinct Category values of its recent rows when it has none). Pure. A tab whose list is
 * unknown (couldn't be read) or empty is not checked, and neither is the placeholder category (`Uncategorized`, used
 * when the AI is off or failed): it is obviously a field to fill in, so flagging it would put a warning on every
 * AI-off suggestion. Also `snapToOptions`, which fixes a case-only difference from an option.
 */
import type { DraftRow, Operation, SpendingTabKey, Warning } from '@budget-helper/contracts';
import { PLACEHOLDER_CATEGORY } from './suggestion-builder.js';

export type CategoryVocab = Partial<Record<SpendingTabKey, readonly string[]>>;

export const NEW_CATEGORY_MESSAGE = "this category isn't in the tab's Category list";

const norm = (s: string) => s.trim().toLowerCase();
const isPlaceholder = (category: string) => norm(category) === norm(PLACEHOLDER_CATEGORY);
const known = (vocab: readonly string[] | undefined) =>
  vocab === undefined || vocab.length === 0 ? undefined : new Set(vocab.map(norm));

/** A tab's Category and Method options (the sheet's dropdowns, or their fallbacks). */
export type TabOptions = Partial<
  Record<SpendingTabKey, { categories?: readonly string[] | undefined; methods?: readonly string[] | undefined }>
>;

/** The option spelled like `value` ignoring case and surrounding spaces, if exactly one spelling matches. */
function optionFor(value: string, options: readonly string[]): string | undefined {
  if (options.includes(value)) return value;
  const matches = new Set(options.filter((o) => norm(o) === norm(value)));
  return matches.size === 1 ? [...matches][0] : undefined;
}

/**
 * Replace a category (and, with `methods: true`, a method) that differs from one of the tab's options only in case
 * or surrounding spaces with the option's exact spelling (owner decision D3, item 2), so the editor's strict pick and
 * the sheet's dropdown take it. Pure. Only judgment fields change: amounts, dates and tabs are never touched, and
 * methods are snapped only where the AI chose them (the fallback; card and Venmo methods come from routing, rule 4).
 * A draft row without a tab is matched against both tabs' options.
 */
export function snapToOptions(
  operations: readonly Operation[],
  draftRow: DraftRow | undefined,
  options: TabOptions,
  opts: { methods: boolean },
): { operations: Operation[]; draftRow: DraftRow | undefined } {
  const snap = (value: string, lists: readonly (readonly string[] | undefined)[]) =>
    optionFor(
      value,
      lists.flatMap((l) => l ?? []),
    ) ?? value;
  const next = operations.map((op): Operation => {
    if (op.type !== 'append' || op.tabKey === 'calcio' || !('category' in op.row)) return op;
    const o = options[op.tabKey];
    return {
      ...op,
      row: {
        ...op.row,
        category: snap(op.row.category, [o?.categories]),
        ...(opts.methods ? { method: snap(op.row.method, [o?.methods]) } : {}),
      },
    };
  });
  if (draftRow === undefined) return { operations: next, draftRow };
  const tabs: SpendingTabKey[] = draftRow.tabKey === undefined ? ['spending', 'partner_spending'] : [draftRow.tabKey];
  const row: DraftRow = { ...draftRow };
  if (row.category !== undefined)
    row.category = snap(
      row.category,
      tabs.map((t) => options[t]?.categories),
    );
  if (opts.methods && row.method !== undefined)
    row.method = snap(
      row.method,
      tabs.map((t) => options[t]?.methods),
    );
  return { operations: next, draftRow: row };
}

/** One warning per append (and for the draft row) whose category isn't in the tab's list. */
export function newCategoryWarnings(
  operations: readonly Operation[],
  draftRow: DraftRow | undefined,
  vocab: CategoryVocab,
): Warning[] {
  const warnings: Warning[] = [];
  operations.forEach((op, opIndex) => {
    if (op.type !== 'append' || op.tabKey === 'calcio' || !('category' in op.row)) return;
    if (isPlaceholder(op.row.category)) return;
    const set = known(vocab[op.tabKey]);
    if (set && !set.has(norm(op.row.category))) {
      warnings.push({ code: 'new_category', opIndex, message: NEW_CATEGORY_MESSAGE });
    }
  });
  if (draftRow?.category !== undefined && !isPlaceholder(draftRow.category)) {
    const tabs: SpendingTabKey[] = draftRow.tabKey === undefined ? ['spending', 'partner_spending'] : [draftRow.tabKey];
    const sets = tabs.map((t) => known(vocab[t]));
    const category = norm(draftRow.category);
    // Without a tab, only flag a category neither tab uses (and only if both are known).
    if (sets.every((s) => s !== undefined) && sets.every((s) => !s.has(category))) {
      warnings.push({ code: 'new_category', message: NEW_CATEGORY_MESSAGE });
    }
  }
  return warnings;
}
