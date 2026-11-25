/**
 * Tab registry (ADR-0007, ARCHITECTURE §3): the column layout of every tab the app writes, plus the conversions
 * between typed rows and sheet cell values. Tab TITLES are private config (`titleEnv`); code only uses tab keys.
 *
 * Only columns A–F are ever written. Conversions are pure; the Sheets adapter is the only caller.
 */
import { CalcioRow, SheetCalcioRow, SheetSpendingRow, SpendingRow, type TabKey } from '@budget-helper/contracts';
import { formatTabDate, parseSheetDate, type TabDateFormat } from './dates.js';
import { centsToSheetNumber, parseMoneyToCents, sheetNumberToCents } from './money.js';

const SPENDING_HEADERS = ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'] as const;
const CALCIO_HEADERS = ['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period'] as const;

interface TabDef<Write, Read> {
  /** Config key holding the tab's title. */
  readonly titleEnv: string;
  /** Row 1, columns A–F, exactly as they must appear in the sheet. */
  readonly headers: readonly [string, string, string, string, string, string];
  readonly columns: 'A:F';
  readonly dateFormat: TabDateFormat;
  /** Strict schema for rows the app writes. */
  readonly rowSchema: Write;
  /** Lenient schema for rows read back from the sheet (blank cells allowed where hand-typed rows have them). */
  readonly sheetRowSchema: Read;
}

const spendingTab = {
  headers: SPENDING_HEADERS,
  columns: 'A:F',
  dateFormat: 'M/D/YYYY',
  rowSchema: SpendingRow,
  sheetRowSchema: SheetSpendingRow,
} as const;

export const TABS = {
  spending: { titleEnv: 'TAB_SPENDING_TITLE', ...spendingTab },
  partner_spending: { titleEnv: 'TAB_PARTNER_SPENDING_TITLE', ...spendingTab },
  calcio: {
    titleEnv: 'TAB_CALCIO_TITLE',
    headers: CALCIO_HEADERS,
    columns: 'A:F',
    dateFormat: 'M/D/YY',
    rowSchema: CalcioRow,
    sheetRowSchema: SheetCalcioRow,
  },
} as const satisfies {
  spending: TabDef<typeof SpendingRow, typeof SheetSpendingRow>;
  partner_spending: TabDef<typeof SpendingRow, typeof SheetSpendingRow>;
  calcio: TabDef<typeof CalcioRow, typeof SheetCalcioRow>;
};

/** The row type the app writes to `K`. */
export type RowFor<K extends TabKey> = K extends 'calcio' ? CalcioRow : SpendingRow;
/** The row type read back from `K`. */
export type SheetRowFor<K extends TabKey> = K extends 'calcio' ? SheetCalcioRow : SheetSpendingRow;

/** A cell value as sent to / received from the Sheets API. */
export type SheetCell = string | number;
/** Values for columns A–F, in order. */
export type SheetValues = [SheetCell, SheetCell, SheetCell, SheetCell, SheetCell, SheetCell];

/** A formula (`=`, `+`, `-`, `@`), a leading apostrophe Sheets would eat, or an error value (`#N/A`). */
const FORCE_TEXT_START = /^[=+\-@'#]/;
/** Any Unicode number character: covers numbers, dates, times, percent and currency (`3/4`, `Mar 5`, `$5`, `１２`). */
const HAS_NUMBER = /\p{N}/u;
const BOOLEAN = /^(?:true|false)$/i;

/**
 * Text for a cell written with `valueInputOption=USER_ENTERED`. Without protection Sheets would interpret
 * some text: `=...` as a formula (formula injection from an email's merchant name), `3/4` or `Mar 5` as a date,
 * `1-1` or `12%` as a number, `#N/A` as an error, `TRUE` as a boolean. Such text gets a leading apostrophe,
 * which forces plain text and isn't part of the cell's value.
 *
 * Everything else is written as is, because the apostrophe leaves a hidden "forced text" marker that a Table
 * dropdown column (Category, Method) doesn't accept as a choice, so the row would lose its chip. Plain words,
 * `$x`, `%`, `Jan`, `noon` stay text in Sheets without it. Triggers are checked after leading whitespace.
 * Empty stays empty so the cell is blank. Exported for single-cell writes (the Sheets adapter's `writeCell`).
 */
export function textCell(value: string): string {
  if (value === '') return '';
  const start = value.trimStart();
  const needsQuote = FORCE_TEXT_START.test(start) || HAS_NUMBER.test(start) || BOOLEAN.test(start.trimEnd());
  return needsQuote ? `'${value}` : value;
}

/**
 * A typed row → the six A–F values to write. Validates with the tab's strict schema (throws on an invalid row:
 * operations are validated before publishing, so this is a programming error).
 * Date: tab-formatted text that Sheets parses as a real date. Price and duration: real numbers, so `SUM` works.
 */
export function rowToSheetValues<K extends TabKey>(tabKey: K, row: RowFor<K>): SheetValues {
  const tab = TABS[tabKey];
  if (tabKey === 'calcio') {
    const r = CalcioRow.parse(row);
    return [
      formatTabDate(r.date, tab.dateFormat),
      r.durationMinutes,
      textCell(r.location),
      centsToSheetNumber(r.priceCents),
      textCell(r.notes),
      textCell(r.period ?? ''),
    ];
  }
  const r = SpendingRow.parse(row);
  return [
    formatTabDate(r.date, tab.dateFormat),
    textCell(r.description),
    textCell(r.category),
    textCell(r.method),
    centsToSheetNumber(r.priceCents),
    textCell(r.period ?? ''),
  ];
}

/** Why a sheet row couldn't be read. Never includes cell contents (they can be private; CLAUDE.md rule 8). */
export type SheetRowError = 'empty' | 'invalid_date' | 'invalid_price' | 'invalid_duration' | `invalid_field:${string}`;

export type SheetRowResult<K extends TabKey> = { ok: true; row: SheetRowFor<K> } | { ok: false; reason: SheetRowError };

function cellText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function cellCents(value: unknown): number | undefined {
  if (typeof value === 'number') return sheetNumberToCents(value);
  if (typeof value === 'string') return parseMoneyToCents(value);
  return undefined;
}

function cellMinutes(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/**
 * Cells read from columns A–F → a typed row, validated with the tab's lenient schema. Never throws.
 *
 * The Sheets API renders a whole range one way, and neither way works for every column:
 * - `values`: read with `valueRenderOption=UNFORMATTED_VALUE`. Used for the date (a serial, or text with
 *   `dateTimeRenderOption=FORMATTED_STRING`), price and duration, so a price format that hides cents can't
 *   lose them. Formatted strings (`$12.34`, `11/20/2026`, `11/20/26`) are accepted here too.
 * - `formatted`: the same range read with `FORMATTED_VALUE`. Used for the text columns, because Sheets turns
 *   hand-typed text like `11/17` (a weekly Period) into a date, whose unformatted value is a serial number.
 * Short rows are padded: the API omits trailing empty cells.
 */
export function sheetValuesToRow<K extends TabKey>(
  tabKey: K,
  values: readonly unknown[],
  formatted: readonly unknown[],
): SheetRowResult<K> {
  const cells = Array.from({ length: 6 }, (_, i) => values[i]);
  const text = (i: number) => cellText(formatted[i]);
  if (cells.every((c, i) => cellText(c) === '' && text(i) === '')) return { ok: false, reason: 'empty' };

  const date = parseSheetDate(cells[0]);
  if (date === undefined) return { ok: false, reason: 'invalid_date' };

  const isCalcio = tabKey === 'calcio';
  const priceCents = cellCents(cells[isCalcio ? 3 : 4]);
  if (priceCents === undefined) return { ok: false, reason: 'invalid_price' };

  const period = text(5);
  let candidate: Record<string, unknown>;
  if (isCalcio) {
    const durationMinutes = cellMinutes(cells[1]);
    if (durationMinutes === undefined) return { ok: false, reason: 'invalid_duration' };
    candidate = { date, durationMinutes, location: text(2), priceCents, notes: text(4) };
  } else {
    candidate = { date, description: text(1), category: text(2), method: text(3), priceCents };
  }
  if (period !== '') candidate.period = period;

  const parsed = TABS[tabKey].sheetRowSchema.safeParse(candidate);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? 'row');
    return { ok: false, reason: `invalid_field:${field}` };
  }
  return { ok: true, row: parsed.data as SheetRowFor<K> };
}

/** Header check before every write (DESIGN §10): row 1, A–F must equal the registry's headers exactly. */
export function headersMatch(tabKey: TabKey, header: readonly unknown[]): boolean {
  return TABS[tabKey].headers.every((expected, i) => header[i] === expected);
}
