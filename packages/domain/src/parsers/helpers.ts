/** Small extraction helpers shared by the parsers. Pure. */
import type { LocalDate } from '@budget-helper/contracts';
import { isLocalDate, localDateOf } from '../dates.js';
import { parseMoneyToCents } from '../money.js';
import { monthNameDate } from './text.js';
import type { MessageView } from './types.js';

/** A `$1,234.56`-style amount, exactly two decimals (alerts always show cents). */
export const AMOUNT = String.raw`\$\d{1,3}(?:,\d{3})*\.\d{2}|\$\d+\.\d{2}`;

/** Amount text → positive cents, or `undefined` (never a guess). */
export function amountCents(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const cents = parseMoneyToCents(text);
  return cents !== undefined && cents > 0 ? cents : undefined;
}

/** All whitespace (incl. newlines) collapsed to single spaces: for patterns that a plain-text wrap can split. */
export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The value of a `Label:` in alert text: the rest of the same line if non-empty, otherwise the next non-empty line.
 * Matches the label at the start of a line, case-insensitively.
 */
export function labelValue(text: string, label: string): string | undefined {
  const lines = text.split('\n').map((l) => l.trim());
  const prefix = `${label.toLowerCase()}:`;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.toLowerCase().startsWith(prefix)) continue;
    const rest = line.slice(prefix.length).trim();
    if (rest !== '') return rest;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? '';
      if (next !== '') return next;
    }
    return undefined;
  }
  return undefined;
}

const ymd = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** `11/20/2026` (M/D/YYYY, as written by the bank) → LocalDate. */
export function slashDate(text: string): LocalDate | undefined {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim());
  if (!m) return undefined;
  const date = ymd(Number(m[3]), Number(m[1]), Number(m[2]));
  return isLocalDate(date) ? date : undefined;
}

/** `November 17, 2026` / `Nov 17, 2026` → LocalDate. */
export function longDate(text: string): LocalDate | undefined {
  const d = monthNameDate(text);
  if (!d) return undefined;
  const date = ymd(d.year, d.month, d.day);
  return isLocalDate(date) ? date : undefined;
}

/**
 * The New York date the original message was sent: for a forward, the forwarded header's date (a late forward keeps
 * the original date); for a direct message, Gmail's receive time in New York. Never the UTC date.
 * `undefined` for a forward whose original date couldn't be read: the receive time would be the FORWARD's date,
 * which can be days late, so callers return `invalid_date` instead of falling back.
 */
export function sentDate(view: MessageView): LocalDate | undefined {
  if (view.forwarded) return view.originalDate;
  return localDateOf(view.internalDate);
}

/** Trailing ` -`, `,` etc. left by truncated merchant fields (`TST WETZEL S PRETZELS -`). */
export const trimMerchant = (s: string) => s.replace(/[\s,;:–—-]+$/, '').trim();
