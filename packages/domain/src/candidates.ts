/**
 * Reimbursement candidates (DESIGN §8): which published row a Venmo reimbursement most likely pays back. Pure; the
 * service reads the tab's last rows and passes them in. Built in Stage 6b, ahead of the rest of 5c (owner decision
 * D1): Stage 5c's reimbursed-duplicate check reuses `inCandidateWindow`.
 */
import type { LocalDate, SheetSpendingRow } from '@budget-helper/contracts';
import { addDays, daysBetween } from './dates.js';
import { normalizePersonName } from './routing.js';

/** How many of the tab's last rows are searched. */
export const CANDIDATE_SCAN_ROWS = 200;
/** Rows dated up to this many days before the payment (and not after it). */
export const CANDIDATE_WINDOW_DAYS = 21;
export const MAX_CANDIDATES = 5;

export interface SheetRowAt {
  rowNumber: number;
  row: SheetSpendingRow;
}

export interface CandidateQuery {
  /** The reimbursed amount N, positive cents. */
  amountCents: number;
  /** The payment's New York date. */
  paymentDate: LocalDate;
  /** The Venmo note (may be empty). */
  note: string;
  /** Configured partner name variants (`PARTNER_NAMES`): a description naming her suggests a shared expense. */
  partnerNames: readonly string[];
}

export interface RankedCandidate extends SheetRowAt {
  score: number;
}

/** Words that say nothing about which expense it was. */
const STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'for', 'of', 'to', 'at', 'in', 'on', 'my', 'your', 'me', 'you']);

function tokens(text: string): Set<string> {
  return new Set(
    normalizePersonName(text)
      .split(' ')
      .filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
  );
}

/** Dated from (payment − 21 days) to the payment date, with a price of at least N. */
export function inCandidateWindow(
  row: Pick<SheetSpendingRow, 'date' | 'priceCents'>,
  q: Pick<CandidateQuery, 'amountCents' | 'paymentDate'>,
): boolean {
  return (
    row.date >= addDays(q.paymentDate, -CANDIDATE_WINDOW_DAYS) &&
    row.date <= q.paymentDate &&
    row.priceCents >= q.amountCents
  );
}

/**
 * Score one row. The weights only order rows; they were chosen so that a matching word in the note beats recency,
 * and an exact amount or exact half (a split bill) beats a merely close price.
 */
function score(row: SheetSpendingRow, q: CandidateQuery, noteTokens: Set<string>, partnerTokens: Set<string>): number {
  const desc = tokens(row.description);
  const overlap = noteTokens.size === 0 ? 0 : [...noteTokens].filter((t) => desc.has(t)).length / noteTokens.size;
  const sharedMention = desc.has('with') || [...partnerTokens].some((t) => desc.has(t)) ? 1 : 0;
  const recency = 1 - daysBetween(row.date, q.paymentDate) / CANDIDATE_WINDOW_DAYS;
  const n = q.amountCents;
  // An odd total splits into N and N±1 cents: $72.89 → $36.45 + $36.44.
  const split = row.priceCents === n || Math.abs(row.priceCents - 2 * n) <= 1;
  const closeness = split ? 2 : (n / row.priceCents) * 0.5;
  return 3 * overlap + sharedMention + recency + closeness;
}

/** The best rows first (at most 5): ties go to the later date, then the later row. */
export function rankCandidates(rows: readonly SheetRowAt[], q: CandidateQuery): RankedCandidate[] {
  const noteTokens = tokens(q.note);
  const partnerTokens = new Set(q.partnerNames.flatMap((name) => [...tokens(name)]));
  return rows
    .filter((r) => inCandidateWindow(r.row, q))
    .map((r) => ({ ...r, score: Math.round(score(r.row, q, noteTokens, partnerTokens) * 1000) / 1000 }))
    .sort((a, b) => b.score - a.score || b.row.date.localeCompare(a.row.date) || b.rowNumber - a.rowNumber)
    .slice(0, MAX_CANDIDATES);
}
