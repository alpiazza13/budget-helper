import { z } from 'zod';
import { Cents, LocalDate } from './primitives.js';

/** Tabs the app writes to. Real tab titles come from config; code only knows these keys (DESIGN §4.1). */
export const TabKey = z.enum(['spending', 'partner_spending', 'calcio', 'mfa_money']);
export type TabKey = z.infer<typeof TabKey>;

/** The `partner_spending` tab's name in the app when `PARTNER_TAB_LABEL` is unset. */
export const DEFAULT_PARTNER_TAB_LABEL = 'Partner spending';
/** Longest `PARTNER_TAB_LABEL` (a badge, headings, the Tab picker). */
export const MAX_PARTNER_TAB_LABEL = 40;

/** Tabs that share the Spending column layout (and are the only targets of card routes and `adjust`). */
export const SpendingTabKey = z.enum(['spending', 'partner_spending']);
export type SpendingTabKey = z.infer<typeof SpendingTabKey>;
/** Whether `tabKey` has the Spending column layout (not `calcio`, not `mfa_money`). */
export const isSpendingTab = (tabKey: TabKey): tabKey is SpendingTabKey =>
  tabKey === 'spending' || tabKey === 'partner_spending';

/** Text cells are trimmed. Rows the app writes are capped; rows read from the sheet are not (see below). */
const MAX_TEXT = 500;
/**
 * Calcio Notes hold the whole log minus its lead-in, and logs run long: about 1 in 10 of the owner's past rows is over
 * 500 characters, the longest about 2,400 (owner decision, Stage 5c). Sheets allows 50,000 per cell.
 */
export const MAX_CALCIO_NOTES = 5000;
const blankToUndefined = (v: string) => (v === '' ? undefined : v);

const text = z.string().trim().max(MAX_TEXT);
const requiredText = text.min(1);
/** Optional text. A blank value (e.g. an empty form field or sheet cell) becomes `undefined`. */
const period = text.transform(blankToUndefined).optional();

/** Trimmed text as found in the sheet, any length. Also used for snapshots of sheet rows (`RowRef`). */
export const SheetText = z.string().trim();
const sheetPeriod = SheetText.transform(blankToUndefined).optional();

/*
 * Two schemas per tab (owner decision, Stage 1):
 * - `SpendingRow` / `CalcioRow` are STRICT: what the app writes. Approving requires every field the app fills.
 * - `SheetSpendingRow` / `SheetCalcioRow` are LENIENT: rows already in the sheet, possibly typed by hand with
 *   blank cells. A row with a blank Category must still be found as a reimbursement candidate. They have no
 *   length cap either, so a long hand-typed description doesn't silently drop out of the candidates.
 * Date, Description (spending), Duration (calcio) and Price are required in both.
 */

export const SpendingRow = z.strictObject({
  date: LocalDate,
  description: requiredText,
  category: requiredText,
  method: requiredText,
  priceCents: Cents,
  period,
});
export type SpendingRow = z.infer<typeof SpendingRow>;

export const SheetSpendingRow = z.strictObject({
  ...SpendingRow.shape,
  description: SheetText.min(1),
  category: SheetText,
  method: SheetText,
  period: sheetPeriod,
});
export type SheetSpendingRow = z.infer<typeof SheetSpendingRow>;

export const CalcioRow = z.strictObject({
  date: LocalDate,
  durationMinutes: z
    .number()
    .int()
    .min(0)
    .max(24 * 60),
  location: requiredText,
  priceCents: Cents,
  /** May be empty: the notes are what's left after removing the date and duration from the email. */
  notes: z.string().trim().max(MAX_CALCIO_NOTES),
  period,
});
export type CalcioRow = z.infer<typeof CalcioRow>;

export const SheetCalcioRow = z.strictObject({
  ...CalcioRow.shape,
  location: SheetText,
  notes: SheetText,
  period: sheetPeriod,
});
export type SheetCalcioRow = z.infer<typeof SheetCalcioRow>;

/**
 * One "owes" cell of the `mfa_money` tab (columns E–G): an amount in cents, negative when the debt runs the other way,
 * or `null` for a blank cell.
 */
const OwesCents = Cents.nullable();

/**
 * A row of the `mfa_money` tab (issue #40, ADR-0032): Item · Date · Price · Who Paid · three "X owes Y" amounts · notes.
 * The three owes headers name people, so they come from config (`MFA_MONEY_OWES_HEADERS`, see `mfa.ts`); here they are
 * only positions: `owesCents[0]` is column E, `[1]` F, `[2]` G. Item and Who Paid are required when the app writes a
 * row; Price may be negative (a refund), like every price.
 */
export const MfaMoneyRow = z.strictObject({
  item: requiredText,
  date: LocalDate,
  priceCents: Cents,
  whoPaid: requiredText,
  owesCents: z.tuple([OwesCents, OwesCents, OwesCents]),
  notes: period,
});
export type MfaMoneyRow = z.infer<typeof MfaMoneyRow>;

/** A row read back from the `mfa_money` tab: Who Paid may be blank (typed by hand); no length caps. */
export const SheetMfaMoneyRow = z.strictObject({
  ...MfaMoneyRow.shape,
  item: SheetText.min(1),
  whoPaid: SheetText,
  notes: sheetPeriod,
});
export type SheetMfaMoneyRow = z.infer<typeof SheetMfaMoneyRow>;
