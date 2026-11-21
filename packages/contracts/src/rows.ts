import { z } from 'zod';
import { Cents, LocalDate } from './primitives.js';

/** Tabs the app writes to. Real tab titles come from config; code only knows these keys (DESIGN §4.1). */
export const TabKey = z.enum(['spending', 'partner_spending', 'calcio']);
export type TabKey = z.infer<typeof TabKey>;

/** Tabs that share the Spending column layout (and are the only targets of card routes and `adjust`). */
export const SpendingTabKey = z.enum(['spending', 'partner_spending']);
export type SpendingTabKey = z.infer<typeof SpendingTabKey>;

const MAX_TEXT = 500;
const text = z.string().trim().max(MAX_TEXT);
const requiredText = text.min(1);
/** Optional text. A blank value (e.g. an empty form field or sheet cell) becomes `undefined`. */
const period = text.transform((v) => (v === '' ? undefined : v)).optional();

/*
 * Two schemas per tab (owner decision, Stage 1):
 * - `SpendingRow` / `CalcioRow` are STRICT: what the app writes. Approving requires every field the app fills.
 * - `SheetSpendingRow` / `SheetCalcioRow` are LENIENT: rows already in the sheet, possibly typed by hand with
 *   blank cells. A row with a blank Category must still be found as a reimbursement candidate.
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
  category: text,
  method: text,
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
  notes: text,
  period,
});
export type CalcioRow = z.infer<typeof CalcioRow>;

export const SheetCalcioRow = z.strictObject({
  ...CalcioRow.shape,
  location: text,
});
export type SheetCalcioRow = z.infer<typeof SheetCalcioRow>;
