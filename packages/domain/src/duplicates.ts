/**
 * `possible_duplicate` (DESIGN §6): a proposed append with the same tab, date and amount as a row already in the
 * sheet or in a pending suggestion. Pure; the service gathers the existing entries.
 */
import type { LocalDate, Operation, TabKey, Warning } from '@budget-helper/contracts';

export interface ExistingEntry {
  tabKey: TabKey;
  date: LocalDate;
  priceCents: number;
  source: 'sheet' | 'pending';
}

/** The appends of pending suggestions, as entries to compare against. */
export function pendingEntries(operations: readonly Operation[]): ExistingEntry[] {
  return operations.flatMap((op) =>
    op.type === 'append'
      ? [{ tabKey: op.tabKey, date: op.row.date, priceCents: op.row.priceCents, source: 'pending' as const }]
      : [],
  );
}

/** One warning per append that matches an existing entry. Messages name the source, never row content. */
export function duplicateWarnings(operations: readonly Operation[], existing: readonly ExistingEntry[]): Warning[] {
  const warnings: Warning[] = [];
  operations.forEach((op, opIndex) => {
    if (op.type !== 'append') return;
    const matches = existing.filter(
      (e) => e.tabKey === op.tabKey && e.date === op.row.date && e.priceCents === op.row.priceCents,
    );
    if (matches.length === 0) return;
    const inSheet = matches.some((m) => m.source === 'sheet');
    warnings.push({
      code: 'possible_duplicate',
      opIndex,
      message: inSheet
        ? 'a row with the same date and amount is already in this tab'
        : 'a pending suggestion has a row with the same tab, date and amount',
    });
  });
  return warnings;
}
