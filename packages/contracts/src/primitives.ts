import { z } from 'zod';

/** True when y-m-d is a real calendar date (proleptic Gregorian). Pure arithmetic, no Date. */
export function isCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day <= daysInMonth;
}

const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A local calendar date, `YYYY-MM-DD`, always meaning the date in America/New_York (CLAUDE.md rule 5).
 * Instants become LocalDates only through `localDateOf()` in the domain package.
 */
export const LocalDate = z.string().refine((s) => {
  const m = LOCAL_DATE_RE.exec(s);
  return m !== null && isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}, 'must be a real calendar date in YYYY-MM-DD form');
export type LocalDate = z.infer<typeof LocalDate>;

/** Money in integer cents (CLAUDE.md rule 5). Negative values are allowed (refunds, reimbursement deltas). */
export const Cents = z.number().int().refine(Number.isSafeInteger, 'must be a safe integer');
export type Cents = z.infer<typeof Cents>;

/** Crockford base32 ULID, as generated for every app ID. */
export const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID');
export type Ulid = z.infer<typeof Ulid>;

/**
 * An instant as an ISO 8601 UTC timestamp with exactly millisecond precision (`2026-11-22T10:00:00.000Z`, what
 * `Date.toISOString()` produces). Fixed precision makes string order equal time order, which sort keys and the
 * `byStatus` index rely on. Used for audit fields, never for budget dates.
 */
export const IsoDateTime = z.iso.datetime({ precision: 3 });
export type IsoDateTime = z.infer<typeof IsoDateTime>;
