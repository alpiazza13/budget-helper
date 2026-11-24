/**
 * `new_category` (DESIGN §6): a proposed category that isn't in the tab's vocabulary (the distinct Category values of
 * its recent rows). Pure. A tab whose vocabulary is unknown (couldn't be read) or empty is not checked.
 */
import type { DraftRow, Operation, SpendingTabKey, Warning } from '@budget-helper/contracts';

export type CategoryVocab = Partial<Record<SpendingTabKey, readonly string[]>>;

const norm = (s: string) => s.trim().toLowerCase();
const known = (vocab: readonly string[] | undefined) =>
  vocab === undefined || vocab.length === 0 ? undefined : new Set(vocab.map(norm));

/** One warning per append (and for the draft row) whose category the tab hasn't used before. */
export function newCategoryWarnings(
  operations: readonly Operation[],
  draftRow: DraftRow | undefined,
  vocab: CategoryVocab,
): Warning[] {
  const warnings: Warning[] = [];
  operations.forEach((op, opIndex) => {
    if (op.type !== 'append' || op.tabKey === 'calcio' || !('category' in op.row)) return;
    const set = known(vocab[op.tabKey]);
    if (set && !set.has(norm(op.row.category))) {
      warnings.push({ code: 'new_category', opIndex, message: 'this category is not used in the tab yet' });
    }
  });
  if (draftRow?.category !== undefined) {
    const tabs: SpendingTabKey[] = draftRow.tabKey === undefined ? ['spending', 'partner_spending'] : [draftRow.tabKey];
    const sets = tabs.map((t) => known(vocab[t]));
    const category = norm(draftRow.category);
    // Without a tab, only flag a category neither tab uses (and only if both are known).
    if (sets.every((s) => s !== undefined) && sets.every((s) => !s.has(category))) {
      warnings.push({ code: 'new_category', message: 'this category is not used in the tab yet' });
    }
  }
  return warnings;
}
