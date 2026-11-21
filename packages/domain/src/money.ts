/**
 * Money is integer cents everywhere (CLAUDE.md rule 5). Conversions to/from text never go through
 * floating-point multiplication; conversion to a sheet number happens only for writing cells.
 */

// Optional sign (before or after `$`, not both), optional `$`, either plain digits or correctly comma-grouped
// digits, then optionally `.` and one or two decimals.
const MONEY_RE = /^(?:(-)\$?|\$(-)?|)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/** Largest whole-dollar part we accept: keeps the cents result a safe integer. */
const MAX_DOLLAR_DIGITS = 13;

/**
 * Parse an amount like `$1,234.56`, `12.5`, `-$5.00` or `$-5` into cents. Returns `undefined` for anything
 * else (3+ decimals, bad comma grouping, stray text, empty): parsers must never guess an amount.
 */
export function parseMoneyToCents(text: string): number | undefined {
  const m = MONEY_RE.exec(text.trim());
  if (!m) return undefined;
  const negative = m[1] !== undefined || m[2] !== undefined;
  const whole = (m[3] ?? '').replaceAll(',', '');
  if (whole.replace(/^0+(?=\d)/, '').length > MAX_DOLLAR_DIGITS) return undefined;
  const fraction = (m[4] ?? '').padEnd(2, '0');
  const cents = Number(whole) * 100 + Number(fraction);
  return negative && cents !== 0 ? -cents : cents;
}

function assertCents(cents: number): void {
  if (!Number.isSafeInteger(cents)) throw new RangeError('cents must be a safe integer');
}

/** `123456` → `$1,234.56`, `-500` → `-$5.00`. */
export function formatCents(cents: number): string {
  assertCents(cents);
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rest = String(abs % 100).padStart(2, '0');
  return `${cents < 0 ? '-' : ''}$${dollars}.${rest}`;
}

/** Cents → the number written to a sheet cell (`1234` → `12.34`). Division by 100 yields the nearest double. */
export function centsToSheetNumber(cents: number): number {
  assertCents(cents);
  return cents === 0 ? 0 : cents / 100;
}

/**
 * A number read from a sheet cell → cents, rounded to the nearest cent (a hand-typed formula like `=80/3`
 * can hold fractional cents). Returns `undefined` for non-finite or out-of-range values.
 * Exact half-cents are not rounded consistently (`1.005` → 100 because of binary floating point; `Math.round`
 * rounds negative halves toward +∞). Only hand-typed fractional-cent values are affected, and every read of
 * the same cell gives the same result, so snapshots still compare equal.
 */
export function sheetNumberToCents(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents)) return undefined;
  return cents === 0 ? 0 : cents; // avoid -0
}
