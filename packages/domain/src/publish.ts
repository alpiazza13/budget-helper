/**
 * Pure rules for publishing a suggestion (DESIGN §10, ARCHITECTURE §6.3): what may be published, how a row read back
 * from the sheet is recognised as the one being written, and the safe-adjust comparison. `PublishService` does the
 * I/O.
 */
import {
  isSpendingAppend,
  RowRef,
  SpendingRow,
  type AdjustOperation,
  type Operation,
  type SheetCalcioRow,
  type SheetMfaMoneyRow,
  type SheetSpendingRow,
  type Suggestion,
} from '@budget-helper/contracts';
import { isGroceriesWithoutPeriod } from './grocery-stores.js';

/** Why a suggestion's operations can't be published. Codes, never row content. */
export interface PublishProblem {
  code: 'no_operations' | 'adjust_without_row' | 'adjust_below_zero' | 'groceries_without_period';
  opIndex?: number;
}

/**
 * Publishing refuses: no operations (an unknown card, or a fallback draft not yet completed into an append), an
 * adjust without a picked row, and an adjust that would take the row's price below zero. With `approve`, also a
 * `groceries` spending row with a blank Period (issue #43, owner decision): checked when approving, not on a retry,
 * so a publish that already wrote some rows can always finish.
 */
export function publishProblems(operations: readonly Operation[], opts: { approve?: boolean } = {}): PublishProblem[] {
  if (operations.length === 0) return [{ code: 'no_operations' }];
  const problems: PublishProblem[] = [];
  operations.forEach((op, opIndex) => {
    if (opts.approve === true && isSpendingAppend(op) && isGroceriesWithoutPeriod(op.row)) {
      problems.push({ code: 'groceries_without_period', opIndex });
    }
    if (op.type !== 'adjust') return;
    if (op.rowRef === undefined) problems.push({ code: 'adjust_without_row', opIndex });
    else if (op.rowRef.expected.priceCents + op.deltaCents < 0) problems.push({ code: 'adjust_below_zero', opIndex });
  });
  return problems;
}

/** True when a row read from the sheet holds exactly what an append wrote (the no-double-append check). */
export function rowMatchesAppend(
  op: Extract<Operation, { type: 'append' }>,
  read: SheetSpendingRow | SheetCalcioRow | SheetMfaMoneyRow,
): boolean {
  const a = op.row as Record<string, unknown>;
  const b = read as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    // `period` and `notes` are absent when blank, on both sides; `owesCents` is the one array (null for a blank cell).
    const [x, y] = [a[k], b[k]];
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length || x.some((v, i) => v !== y[i])) return false;
    } else if (x !== y) return false;
  }
  return true;
}

export type AdjustCheck =
  /** The row is as snapshotted: write `newPriceCents`. */
  | { state: 'expected'; newPriceCents: number }
  /** Date and description match and the price already equals the adjusted one: an earlier attempt wrote it. */
  | { state: 'applied' }
  | { state: 'different' };

/**
 * Safe adjust (DESIGN §8): compare a re-read row with the adjust's snapshot. `applied` lets a retry after a lost
 * response finish without subtracting twice. (A row whose original price happened to equal the adjusted one would
 * look applied too; with a non-zero delta that is a different row, and the snapshot date + description still match.)
 */
export function checkAdjust(op: AdjustOperation & { rowRef: RowRef }, read: SheetSpendingRow): AdjustCheck {
  const { expected } = op.rowRef;
  if (read.date !== expected.date || read.description !== expected.description) return { state: 'different' };
  const newPriceCents = expected.priceCents + op.deltaCents;
  if (read.priceCents === expected.priceCents) return { state: 'expected', newPriceCents };
  if (read.priceCents === newPriceCents) return { state: 'applied' };
  return { state: 'different' };
}

/**
 * Edited operations with each adjust's `rowRef` taken from the stored operation at the same index (same tab), never
 * from the edit: only pick-row sets a row, from the sheet (owner decision D2). An adjust whose stored counterpart
 * isn't an adjust on the same tab gets no row (it must be picked).
 */
export function withStoredRowRefs(stored: readonly Operation[], edited: readonly Operation[]): Operation[] {
  return edited.map((op, i) => {
    if (op.type !== 'adjust') return op;
    const rest: AdjustOperation = { type: 'adjust', tabKey: op.tabKey, deltaCents: op.deltaCents };
    const prev = stored[i];
    return prev?.type === 'adjust' && prev.tabKey === op.tabKey && prev.rowRef
      ? { ...rest, rowRef: prev.rowRef }
      : rest;
  });
}

export type PickResult =
  { ok: true; operations: Operation[] } | { ok: false; code: 'not_an_adjust' | 'description_blank' };

/**
 * Point an adjust at a sheet row (DESIGN §8). The snapshot is the row as read. For a self↔partner reimbursement (an
 * adjust on one spending tab plus the payer's provisional append on the other), the append takes the original row's
 * date, description, category and period (Q3), keeping its own where the original's is blank or too long to write.
 * Only that provisional append is changed: an operation sync proposed as an append on the other tab, at the same
 * position (`aiOperations`). A row the user added in the editor (issue #39) is never overwritten.
 */
export function pickRow(
  suggestion: Pick<Suggestion, 'kind' | 'operations' | 'aiOperations'>,
  opIndex: number,
  rowNumber: number,
  read: SheetSpendingRow,
): PickResult {
  const target = suggestion.operations[opIndex];
  if (target?.type !== 'adjust') return { ok: false, code: 'not_an_adjust' };
  if (read.description === '') return { ok: false, code: 'description_blank' };
  const rowRef = RowRef.parse({
    rowNumber,
    expected: { date: read.date, description: read.description, priceCents: read.priceCents },
  });
  const operations = suggestion.operations.map((op, i): Operation => {
    if (i === opIndex) return { ...target, rowRef };
    if (suggestion.kind !== 'reimbursement' || !isSpendingAppend(op)) return op;
    if (op.tabKey === target.tabKey) return op;
    const proposed = suggestion.aiOperations[i];
    if (proposed?.type !== 'append' || proposed.tabKey !== op.tabKey) return op;
    const fits = (field: 'description' | 'category' | 'period', value: string) =>
      SpendingRow.shape[field].safeParse(value).success;
    const row: SpendingRow = {
      method: op.row.method,
      priceCents: op.row.priceCents,
      date: read.date,
      description: fits('description', read.description) ? read.description : op.row.description,
      category: fits('category', read.category) ? read.category : op.row.category,
    };
    // The original's period, or none: a blank original period means a blank one here too.
    if (read.period !== undefined && fits('period', read.period)) row.period = read.period;
    return { ...op, row };
  });
  return { ok: true, operations };
}
