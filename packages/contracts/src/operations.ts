import { z } from 'zod';
import { Cents, LocalDate } from './primitives.js';
import { CalcioRow, isSpendingTab, MfaMoneyRow, SheetText, SpendingRow, SpendingTabKey } from './rows.js';

/** Sheet row numbers are 1-based and row 1 is the header, so data rows start at 2. */
export const DataRowNumber = z.number().int().min(2);

const AppendSpending = z.strictObject({ type: z.literal('append'), tabKey: SpendingTabKey, row: SpendingRow });
const AppendCalcio = z.strictObject({ type: z.literal('append'), tabKey: z.literal('calcio'), row: CalcioRow });
const AppendMfaMoney = z.strictObject({ type: z.literal('append'), tabKey: z.literal('mfa_money'), row: MfaMoneyRow });

/**
 * Add a row. The row type must match the tab: calcio rows only on `calcio`, MFA rows only on `mfa_money`, spending rows
 * only on spending tabs. Only the editor makes `mfa_money` appends (issue #40): sync never proposes one.
 */
export const AppendOperation = z.discriminatedUnion('tabKey', [AppendSpending, AppendCalcio, AppendMfaMoney]);
export type AppendOperation = z.infer<typeof AppendOperation>;

/** Snapshot of the row an adjust targets. The write is refused if the row no longer matches (DESIGN §8). */
export const RowRef = z.strictObject({
  rowNumber: DataRowNumber,
  expected: z.strictObject({
    date: LocalDate,
    /** Trimmed like rows read from the sheet, so the snapshot compares equal to a re-read row. */
    description: SheetText.min(1),
    priceCents: Cents,
  }),
});
export type RowRef = z.infer<typeof RowRef>;

/**
 * Change an existing row's price by `deltaCents` (negative for reimbursements). Spending-style tabs only.
 * `rowRef` is absent until a row is picked: sync can't know which row a reimbursement belongs to (candidates are
 * ranked when the suggestion is viewed, DESIGN §8), so it creates the adjust without one. Publishing refuses an adjust
 * without `rowRef`.
 */
export const AdjustOperation = z.strictObject({
  type: z.literal('adjust'),
  tabKey: SpendingTabKey,
  rowRef: RowRef.optional(),
  deltaCents: Cents.refine((n) => n !== 0, 'must not be zero'),
});
export type AdjustOperation = z.infer<typeof AdjustOperation>;

export const Operation = z.discriminatedUnion('type', [AppendOperation, AdjustOperation]);
export type Operation = z.infer<typeof Operation>;

/** An append to one of the spending tabs (its row has Description, Category and Method). */
export type SpendingAppend = z.infer<typeof AppendSpending>;
export const isSpendingAppend = (op: Operation): op is SpendingAppend =>
  op.type === 'append' && isSpendingTab(op.tabKey);

export const OpState = z.enum(['todo', 'writing', 'done', 'failed']);
export type OpState = z.infer<typeof OpState>;

/** Per-operation publish progress, so a retry resumes where it stopped (DESIGN §10). */
export const OpStatus = z.strictObject({
  index: z.number().int().min(0),
  state: OpState,
  rowNumber: DataRowNumber.optional(),
  error: z.string().optional(),
});
export type OpStatus = z.infer<typeof OpStatus>;
