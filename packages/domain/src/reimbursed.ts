/**
 * The reimbursed-row duplicate check (Stage 5c, owner decision D3; DESIGN §6). Rows are kept net of reimbursements,
 * so a purchase already entered and already paid back no longer matches its card alert: alert $72.89, the partner's
 * Venmo reimbursement $36.45, the row now $36.44. The exact-match `possible_duplicate` misses that; this check flags a
 * card append when its tab has a row on the same date priced at the alert minus a known reimbursement into that tab.
 * Pure; it shares the reimbursement window with the candidate finder (`inCandidateWindow`).
 */
import {
  isSpendingAppend,
  type LocalDate,
  type Operation,
  type SheetSpendingRow,
  type SpendingTabKey,
  type Suggestion,
  type Warning,
} from '@budget-helper/contracts';
import { inCandidateWindow } from './candidates.js';
import { VENMO_METHOD } from './suggestion-builder.js';

/** A reimbursement into `tabKey` that the sheet already reflects. */
export interface KnownReimbursement {
  tabKey: SpendingTabKey;
  amountCents: number;
  /** The payment's New York date. */
  paymentDate: LocalDate;
  /**
   * `app`: an adjust the app published (the row may be dated up to 21 days before the payment). `sheet`: the other
   * person's Venmo row, which carries the original row's date (DESIGN §8), so only that exact date counts.
   */
  source: 'app' | 'sheet';
  /** `app` only: the row as it was before the adjust (its snapshot), which identifies the original exactly. */
  original?: { date: LocalDate; priceCents: number };
}

const OTHER_TAB: Readonly<Record<SpendingTabKey, SpendingTabKey>> = {
  spending: 'partner_spending',
  partner_spending: 'spending',
};

/**
 * Reimbursements the app published: each written `adjust` of a published Venmo suggestion (the payment's date, the
 * amount, the row's snapshot).
 */
export function appReimbursements(published: readonly Suggestion[]): KnownReimbursement[] {
  const out: KnownReimbursement[] = [];
  for (const s of published) {
    if (s.status !== 'published' || s.parsedEvent?.type !== 'venmo_payment') continue;
    const paymentDate = s.parsedEvent.date;
    for (const op of s.operations) {
      if (op.type !== 'adjust' || op.deltaCents >= 0) continue;
      out.push({
        tabKey: op.tabKey,
        amountCents: -op.deltaCents,
        paymentDate,
        source: 'app',
        ...(op.rowRef === undefined
          ? {}
          : { original: { date: op.rowRef.expected.date, priceCents: op.rowRef.expected.priceCents } }),
      });
    }
  }
  return out;
}

/**
 * Reimbursements the sheet shows between the owner and the partner (DESIGN §8): when one pays the other back, the
 * payer gets a `Venmo` row with the original's date and the amount. So every Venmo row of the *other* spending tab is
 * a possible reimbursement into `tab` on that date. Hand-entered history counts too.
 */
export function sheetReimbursements(
  tab: SpendingTabKey,
  otherTabRows: readonly SheetSpendingRow[],
): KnownReimbursement[] {
  return otherTabRows
    .filter((r) => r.method.trim().toLowerCase() === VENMO_METHOD.toLowerCase() && r.priceCents > 0)
    .map((r) => ({ tabKey: tab, amountCents: r.priceCents, paymentDate: r.date, source: 'sheet' as const }));
}

/** The spending tab whose Venmo rows show reimbursements into `tab`. */
export function reimbursementEvidenceTab(tab: SpendingTabKey): SpendingTabKey {
  return OTHER_TAB[tab];
}

/** Whether `r` explains a row of `netCents` on `date` for a purchase of `alertCents` on that date. */
function explains(r: KnownReimbursement, date: LocalDate, alertCents: number, netCents: number): boolean {
  if (r.amountCents >= alertCents || alertCents - r.amountCents !== netCents) return false;
  if (r.source === 'sheet') return r.paymentDate === date;
  return inCandidateWindow({ date, priceCents: alertCents }, r);
}

/**
 * One `possible_duplicate` per spending append (a card purchase) whose tab already has its reimbursed row: a row on
 * the same date priced at the alert minus a known reimbursement into the tab (within the reimbursement window), or
 * the exact row an app-published reimbursement adjusted (same date and original price). An append whose exact
 * amount is already in the tab is left to the exact-match check. Messages never name row content.
 */
export function reimbursedDuplicateWarnings(
  operations: readonly Operation[],
  rows: Partial<Record<SpendingTabKey, readonly SheetSpendingRow[]>>,
  reimbursements: readonly KnownReimbursement[],
): Warning[] {
  const warnings: Warning[] = [];
  operations.forEach((op, opIndex) => {
    if (!isSpendingAppend(op)) return;
    const { date, priceCents } = op.row;
    const tabRows = (rows[op.tabKey] ?? []).filter((r) => r.date === date);
    if (tabRows.some((r) => r.priceCents === priceCents)) return;
    const into = reimbursements.filter((r) => r.tabKey === op.tabKey);
    const hit =
      into.some((r) => r.original?.date === date && r.original.priceCents === priceCents) ||
      tabRows.some((row) => into.some((r) => explains(r, date, priceCents, row.priceCents)));
    if (!hit) return;
    warnings.push({
      code: 'possible_duplicate',
      opIndex,
      message: 'a row on this date matches this amount minus a reimbursement already applied',
    });
  });
  return warnings;
}
