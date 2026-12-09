/**
 * Date utilities (CLAUDE.md rule 5): budget dates are local calendar dates, `YYYY-MM-DD`, in America/New_York.
 *
 * - `localDateOf()` is the ONLY place an instant (an email's send time, `Clock.now()`) becomes a date. Emails are
 *   often sent after midnight UTC while it is still the previous evening in New York, so the UTC date is wrong.
 * - Everything else works on `YYYY-MM-DD` strings with calendar arithmetic that never depends on the host time zone.
 * - Tab formats: `M/D/YYYY` (spending tabs) and `M/D/YY` (calcio). Two-digit years always mean 20YY.
 */
import { TZDate } from '@date-fns/tz';
import { isCalendarDate, LocalDate } from '@budget-helper/contracts';

export const LOCAL_TIME_ZONE = 'America/New_York';

export type TabDateFormat = 'M/D/YYYY' | 'M/D/YY';

interface Ymd {
  year: number;
  month: number;
  day: number;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function toLocalDate({ year, month, day }: Ymd): LocalDate {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

function toYmd(date: LocalDate): Ymd {
  if (!LocalDate.safeParse(date).success) throw new RangeError('not a valid YYYY-MM-DD date');
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return { year, month, day };
}

/** True when `value` is a valid `YYYY-MM-DD` calendar date. */
export function isLocalDate(value: unknown): value is LocalDate {
  return LocalDate.safeParse(value).success;
}

/**
 * The LocalDate for a year, month (1–12) and day, or `undefined` when that isn't a real date (Feb 29 in a non-leap
 * year, Apr 31, month 13). The one place parsers build a date from parts they read.
 */
export function localDateFrom(year: number, month: number, day: number): LocalDate | undefined {
  const date = toLocalDate({ year, month, day });
  return isLocalDate(date) ? date : undefined;
}

/** The calendar date in America/New_York at `instant` (a Date or epoch milliseconds). */
export function localDateOf(instant: Date | number): LocalDate {
  const ms = typeof instant === 'number' ? instant : instant.getTime();
  if (!Number.isFinite(ms)) throw new RangeError('invalid instant');
  const zoned = new TZDate(ms, LOCAL_TIME_ZONE);
  const date = toLocalDate({ year: zoned.getFullYear(), month: zoned.getMonth() + 1, day: zoned.getDate() });
  if (!isLocalDate(date)) throw new RangeError('instant out of range');
  return date;
}

const MS_PER_DAY = 86_400_000;

/** Day number since 1970-01-01, by calendar arithmetic in UTC (no host time zone involved). */
function dayNumber({ year, month, day }: Ymd): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day); // setUTCFullYear, unlike Date.UTC, doesn't remap years 0–99 to 19xx
  return Math.round(d.getTime() / MS_PER_DAY);
}

function fromDayNumber(n: number): LocalDate {
  const d = new Date(n * MS_PER_DAY);
  if (!Number.isFinite(d.getTime())) throw new RangeError('date out of range');
  const ymd = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  if (ymd.year < 1 || ymd.year > 9999) throw new RangeError('date out of range');
  return toLocalDate(ymd);
}

/** `date` plus `days` calendar days (negative to go back). */
export function addDays(date: LocalDate, days: number): LocalDate {
  if (!Number.isInteger(days)) throw new RangeError('days must be an integer');
  return fromDayNumber(dayNumber(toYmd(date)) + days);
}

/**
 * The instant `date` begins in America/New_York (midnight there), e.g. for "mail since Nov 1" (`sync:init --since`).
 * The inverse of `localDateOf` at the start of a day; DST is handled by the time zone database.
 */
export function startOfLocalDay(date: LocalDate): Date {
  const { year, month, day } = toYmd(date);
  const instant = new Date(new TZDate(year, month - 1, day, 0, 0, 0, 0, LOCAL_TIME_ZONE).getTime());
  if (localDateOf(instant) !== date) throw new RangeError('date out of range');
  return instant;
}

/** Calendar days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  return dayNumber(toYmd(to)) - dayNumber(toYmd(from));
}

/** Sort comparator for LocalDates. */
export function compareLocalDates(a: LocalDate, b: LocalDate): -1 | 0 | 1 {
  toYmd(a);
  toYmd(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Format for a tab: `M/D/YYYY` → `11/5/2026`, `M/D/YY` → `11/5/26`. No zero padding on month or day. */
export function formatTabDate(date: LocalDate, format: TabDateFormat): string {
  const { year, month, day } = toYmd(date);
  if (format === 'M/D/YYYY') return `${month}/${day}/${year}`;
  if (year < 2000 || year > 2099) throw new RangeError('M/D/YY can only represent years 2000–2099');
  return `${month}/${day}/${pad2(year % 100)}`;
}

const TAB_DATE_RE: Record<TabDateFormat, RegExp> = {
  'M/D/YYYY': /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/,
  'M/D/YY': /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/,
};

/**
 * Parse a date written in exactly `format` (surrounding whitespace and zero-padded month/day are tolerated).
 * Returns `undefined` for anything else, including the other tab's format, impossible dates like 2/30, and
 * `M/D/YYYY` years outside 1900–2099 (a typo in a budget row, not a real date).
 */
export function parseTabDate(text: string, format: TabDateFormat): LocalDate | undefined {
  const m = TAB_DATE_RE[format].exec(text.trim());
  if (!m) return undefined;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const year = format === 'M/D/YY' ? 2000 + Number(m[3]) : Number(m[3]);
  if (year < 1900 || year > 2099) return undefined;
  return isCalendarDate(year, month, day) ? toLocalDate({ year, month, day }) : undefined;
}

/** Google Sheets date serials count days from 1899-12-30. */
const SHEETS_EPOCH_DAY = dayNumber({ year: 1899, month: 12, day: 30 });

/**
 * Lenient reader for a date cell already in the sheet (rows may have been typed by hand):
 * - a Sheets date serial number (the time-of-day fraction is ignored),
 * - `M/D/YYYY` or `M/D/YY` text (two-digit years mean 20YY),
 * - `YYYY-MM-DD` text.
 * Returns `undefined` when the value isn't a recognizable date.
 */
export function parseSheetDate(value: unknown): LocalDate | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1 || value > 2_958_465 /* 9999-12-31 */) return undefined;
    return fromDayNumber(SHEETS_EPOCH_DAY + Math.floor(value));
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (isLocalDate(text)) return text;
  return parseTabDate(text, 'M/D/YYYY') ?? parseTabDate(text, 'M/D/YY');
}
