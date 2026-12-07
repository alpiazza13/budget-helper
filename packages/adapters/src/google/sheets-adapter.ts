/**
 * Sheets adapter (`SheetPort`, DESIGN §10, ARCHITECTURE §3) for the budget spreadsheet, as the service account
 * (Editor on that one spreadsheet only). Tab titles come from config; code uses tab keys.
 *
 * Write safety (CLAUDE.md rule 6): only the tab's registered columns are ever written (A–F, or A–H for `mfa_money`,
 * ADR-0032; `writeCell` stays within A–F), every write first checks the tab's header row
 * (cached per adapter instance once it matched), `writeRow` refuses a row that already has content, and the next row
 * comes from column A (never `values.append`: summary formulas sit to the right of the data). The one structural
 * change: when the next row is past the end of a full tab, `writeRow` adds the missing blank rows (at most
 * `MAX_GROW_ROWS`) at the bottom first, as you would by hand; no existing cell changes.
 *
 * Reads use one `spreadsheets.get` with grid data, which returns each cell's value (`effectiveValue`: dates as
 * serials, prices with all their cents) AND its displayed text (`formattedValue`: a typed `11/17` period stays
 * `11/17`) from the same snapshot; `sheetValuesToRow` needs both.
 *
 * URLs and Google's error messages contain the tab title (the partner's is private): neither is ever logged or put
 * in an error (`errors.ts`).
 */
import type {
  DropdownList,
  DropdownLists,
  GroceryStoresRead,
  SheetColumn,
  SheetPort,
  SheetRowRead,
} from '@budget-helper/app-services';
import { GoogleApiError, RowNotEmptyError, SchemaMismatchError } from '@budget-helper/app-services';
import type { MfaOwesHeaders, SpendingTabKey, TabKey } from '@budget-helper/contracts';
import {
  TABS,
  cleanStoreList,
  headersMatch,
  rowToSheetValues,
  sheetValuesToRow,
  textCell,
  type RowFor,
} from '@budget-helper/domain';
import { sheets, type sheets_v4 } from '@googleapis/sheets';
import { JWT } from 'google-auth-library';
import type { SheetsConfig } from '../config.js';
import { authOptions, callGoogle, clientOptions, type GoogleClientOptions } from './errors.js';
import { loadServiceAccountKey, type ServiceAccountKey } from './service-account.js';

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

/** Rows the category vocabulary is drawn from (DESIGN §12: "distinct Category values in recent rows"). */
export const VOCAB_ROWS = 500;
/** Upper bound for one `readRows` call, so a typo can't request the whole sheet. */
export const MAX_READ_ROWS = 5000;

/** Most blank rows `writeRow` adds to a full tab in one go (normally 1: the next row is just past the grid). */
export const MAX_GROW_ROWS = 10;

/** Columns `writeCell` may write (an adjusted price is in E; adjusts are on spending tabs only). */
const CELL_COLUMNS: readonly SheetColumn[] = ['A', 'B', 'C', 'D', 'E', 'F'];

/** The tab's last written column (F, or H for `mfa_money`): every row range ends there. */
const lastColumn = (tabKey: TabKey) => TABS[tabKey].lastColumn;
const width = (tabKey: TabKey) => TABS[tabKey].width;

interface Grid {
  sheetId: number;
  rowCount: number;
}

export interface SheetsAdapterOptions {
  client: sheets_v4.Sheets;
  spreadsheetId: string;
  /** The tab title for each tab key (`TAB_*_TITLE`). */
  titles: Readonly<Record<TabKey, string>>;
  /** `MFA_MONEY_OWES_HEADERS`: part of the `mfa_money` header check. Names people: never logged or put in an error. */
  mfaOwesHeaders: MfaOwesHeaders;
  /** `TAB_GROCERY_STORES_TITLE` (issue #43): the read-only store list's tab. Unset: `readGroceryStores` is off. */
  groceryStoresTitle?: string | undefined;
}

/** Row 1 of the "Grocery stores tracked" tab, exactly. */
export const GROCERY_STORES_HEADER = 'Store Name';
/** Most store names read (a typo'd range can't pull a huge column). */
export const MAX_GROCERY_STORES = 1000;

/** `'Tab title'!A1:F1`: a title is always quoted, with `'` doubled (Sheets A1 notation). */
export function a1(title: string, range: string): string {
  return `'${title.replaceAll("'", "''")}'!${range}`;
}

function assertRowNumber(n: number): void {
  // Row 1 is the header; it is checked, never written.
  if (!Number.isSafeInteger(n) || n < 2) throw new RangeError('row number must be an integer >= 2');
}

/** An `ExtendedValue` as the unformatted value `sheetValuesToRow` expects (numbers stay numbers). */
function cellValue(cell: sheets_v4.Schema$CellData | undefined): unknown {
  const v = cell?.effectiveValue;
  if (!v) return undefined;
  if (typeof v.numberValue === 'number') return v.numberValue;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.boolValue === 'boolean') return String(v.boolValue);
  // errorValue (#REF!, #N/A…): no usable value.
  return undefined;
}

const nonBlank = (v: unknown) => (typeof v === 'string' ? v.trim() !== '' : v !== undefined && v !== null);

export class SheetsAdapter implements SheetPort {
  private readonly api: sheets_v4.Resource$Spreadsheets;
  /** Tabs whose header matched during this adapter's lifetime (one per invocation; DESIGN §10 "cached"). */
  private readonly checkedHeaders = new Set<TabKey>();

  readonly mfaOwesHeaders: MfaOwesHeaders;

  constructor(private readonly opts: SheetsAdapterOptions) {
    this.api = opts.client.spreadsheets;
    this.mfaOwesHeaders = opts.mfaOwesHeaders;
  }

  private range(tabKey: TabKey, range: string): string {
    return a1(this.opts.titles[tabKey], range);
  }

  /** Every Sheets call names its tab (by key) in errors: `sheets readHeader(partner_spending) failed: …`. */
  private call<T>(tabKey: TabKey, operation: string, fn: () => Promise<T>): Promise<T> {
    return callGoogle('sheets', operation, fn, { tabKey });
  }

  private fail(tabKey: TabKey, operation: string, status: number, reason: string): GoogleApiError {
    return new GoogleApiError('sheets', operation, status, reason, { tabKey });
  }

  async readHeader(tabKey: TabKey): Promise<string[]> {
    const res = await this.call(tabKey, 'readHeader', () =>
      this.api.values.get({
        spreadsheetId: this.opts.spreadsheetId,
        range: this.range(tabKey, `A1:${lastColumn(tabKey)}1`),
        valueRenderOption: 'FORMATTED_VALUE',
      }),
    );
    return (res.data.values?.[0] ?? []).map((v) => String(v));
  }

  private async assertHeader(tabKey: TabKey): Promise<void> {
    if (this.checkedHeaders.has(tabKey)) return;
    if (!headersMatch(tabKey, await this.readHeader(tabKey), this.mfaOwesHeaders)) {
      throw new SchemaMismatchError(tabKey);
    }
    this.checkedHeaders.add(tabKey);
  }

  async readRows<K extends TabKey>(tabKey: K, range: { fromRow: number; toRow: number }): Promise<SheetRowRead<K>[]> {
    const { fromRow, toRow } = range;
    assertRowNumber(fromRow);
    if (!Number.isSafeInteger(toRow) || toRow < fromRow || toRow - fromRow >= MAX_READ_ROWS) {
      throw new RangeError(`toRow must be >= fromRow and the range at most ${MAX_READ_ROWS} rows`);
    }
    const res = await this.call(tabKey, 'readRows', () =>
      this.api.get({
        spreadsheetId: this.opts.spreadsheetId,
        ranges: [this.range(tabKey, `A${fromRow}:${lastColumn(tabKey)}${toRow}`)],
        includeGridData: true,
        fields: 'sheets(data(startRow,rowData(values(effectiveValue,formattedValue))))',
      }),
    );
    const grid = res.data.sheets?.[0]?.data?.[0];
    // startRow is 0-based and omitted when 0; the API also omits trailing empty rows.
    const firstRow = (grid?.startRow ?? fromRow - 1) + 1;
    const rows: SheetRowRead<K>[] = [];
    (grid?.rowData ?? []).forEach((rowData, i) => {
      const cells = rowData.values ?? [];
      const columns = Array.from({ length: width(tabKey) }, (_, c) => c);
      const values = columns.map((c) => cellValue(cells[c]));
      const formatted = columns.map((c) => cells[c]?.formattedValue ?? undefined);
      const result = sheetValuesToRow(tabKey, values, formatted);
      if (!result.ok && result.reason === 'empty') return;
      rows.push({ rowNumber: firstRow + i, result });
    });
    return rows;
  }

  async findNextEmptyRow(tabKey: TabKey): Promise<number> {
    const res = await this.call(tabKey, 'findNextEmptyRow', () =>
      this.api.values.get({
        spreadsheetId: this.opts.spreadsheetId,
        range: this.range(tabKey, 'A:A'),
        majorDimension: 'ROWS',
        valueRenderOption: 'FORMATTED_VALUE',
      }),
    );
    // The API returns rows up to the last non-empty cell of column A, trailing empties omitted.
    const values = res.data.values ?? [];
    let last = values.length;
    while (last > 0 && !nonBlank(values[last - 1]?.[0])) last--;
    return Math.max(last + 1, 2);
  }

  /** The tab's numeric ID and grid height (rows that exist, filled or not). */
  private async grid(tabKey: TabKey): Promise<Grid> {
    const res = await this.call(tabKey, 'grid', () =>
      this.api.get({
        spreadsheetId: this.opts.spreadsheetId,
        ranges: [this.range(tabKey, 'A1')],
        fields: 'sheets(properties(sheetId,gridProperties(rowCount)))',
      }),
    );
    const props = res.data.sheets?.[0]?.properties;
    const sheetId = props?.sheetId;
    const rowCount = props?.gridProperties?.rowCount;
    if (typeof sheetId !== 'number' || typeof rowCount !== 'number') {
      throw this.fail(tabKey, 'grid', res.status, 'MISSING_GRID');
    }
    return { sheetId, rowCount };
  }

  /**
   * Whether the tab's columns (A–F, or A–H) of the row hold anything. A row past the grid (a tab with no spare rows left) doesn't exist yet,
   * so it's empty, but Sheets refuses to read or write it (400): on a 400 the grid height decides.
   */
  private async rowState(tabKey: TabKey, rowNumber: number): Promise<'empty' | 'filled' | { pastGrid: Grid }> {
    try {
      const existing = await this.call(tabKey, 'writeRow.check', () =>
        this.api.values.get({
          spreadsheetId: this.opts.spreadsheetId,
          range: this.range(tabKey, `A${rowNumber}:${lastColumn(tabKey)}${rowNumber}`),
          valueRenderOption: 'FORMATTED_VALUE',
        }),
      );
      return (existing.data.values?.[0] ?? []).some(nonBlank) ? 'filled' : 'empty';
    } catch (e) {
      // Past-the-grid reads fail with exactly this; anything else is a real error.
      if (!(e instanceof GoogleApiError) || e.status !== 400 || e.reason !== 'INVALID_ARGUMENT') throw e;
      const grid = await this.grid(tabKey);
      if (rowNumber <= grid.rowCount) throw e;
      return { pastGrid: grid };
    }
  }

  /**
   * Add blank rows at the bottom of the tab so `rowNumber` exists (owner decision, Stage 4; CLAUDE.md rule 6): the
   * same as adding rows by hand. No existing cell changes. The rows are inserted at the very end, inheriting the last
   * row's formatting and validation (a currency Price, a date format, dropdowns), so the new row looks like the
   * others. Only a few rows at a time: a bigger gap means the next row was computed wrongly, so the write is refused.
   */
  private async growTo(tabKey: TabKey, rowNumber: number, grid: Grid): Promise<void> {
    const missing = rowNumber - grid.rowCount;
    if (missing > MAX_GROW_ROWS) throw new RangeError(`row ${rowNumber} is ${missing} rows past the end of the tab`);
    await this.call(tabKey, 'writeRow.grow', () =>
      this.api.batchUpdate({
        spreadsheetId: this.opts.spreadsheetId,
        requestBody: {
          requests: [
            {
              insertDimension: {
                range: { sheetId: grid.sheetId, dimension: 'ROWS', startIndex: grid.rowCount, endIndex: rowNumber },
                inheritFromBefore: true,
              },
            },
          ],
        },
      }),
    );
  }

  async writeRow<K extends TabKey>(tabKey: K, rowNumber: number, row: RowFor<K>): Promise<void> {
    assertRowNumber(rowNumber);
    const values = rowToSheetValues(tabKey, row);
    await this.assertHeader(tabKey);
    const target = this.range(tabKey, `A${rowNumber}:${lastColumn(tabKey)}${rowNumber}`);
    if (values.length !== width(tabKey)) throw new RangeError('row has the wrong number of columns for its tab');

    const state = await this.rowState(tabKey, rowNumber);
    if (state === 'filled') throw new RowNotEmptyError(tabKey, rowNumber);
    if (state !== 'empty') await this.growTo(tabKey, rowNumber, state.pastGrid);

    const res = await this.call(tabKey, 'writeRow', () =>
      this.api.values.update({
        spreadsheetId: this.opts.spreadsheetId,
        range: target,
        valueInputOption: 'USER_ENTERED',
        requestBody: { range: target, majorDimension: 'ROWS', values: [values] },
      }),
    );
    if (res.data.updatedRows !== 1) throw this.fail(tabKey, 'writeRow', res.status, 'UNEXPECTED_UPDATE');
  }

  async writeCell(tabKey: TabKey, rowNumber: number, column: SheetColumn, value: number | string): Promise<void> {
    assertRowNumber(rowNumber);
    if (!CELL_COLUMNS.includes(column)) throw new RangeError('column must be A-F');
    if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('value must be a finite number');
    // Clearing cells isn't a v1 operation (and its update count is unverified); refuse rather than guess.
    if (value === '') throw new RangeError('value must not be empty');
    const cell = typeof value === 'string' ? textCell(value) : value;
    await this.assertHeader(tabKey);
    const target = this.range(tabKey, `${column}${rowNumber}`);
    const res = await this.call(tabKey, 'writeCell', () =>
      this.api.values.update({
        spreadsheetId: this.opts.spreadsheetId,
        range: target,
        valueInputOption: 'USER_ENTERED',
        requestBody: { range: target, majorDimension: 'ROWS', values: [[cell]] },
      }),
    );
    if (res.data.updatedCells !== 1) throw this.fail(tabKey, 'writeCell', res.status, 'UNEXPECTED_UPDATE');
  }

  async readCategoryVocab(tabKey: SpendingTabKey): Promise<string[]> {
    const next = await this.findNextEmptyRow(tabKey);
    const toRow = next - 1;
    const fromRow = Math.max(2, next - VOCAB_ROWS);
    if (toRow < fromRow) return [];
    const rows = await this.readRows(tabKey, { fromRow, toRow });
    // Group case-insensitively; show each category in its most used spelling.
    const groups = new Map<string, Map<string, number>>();
    for (const { result } of rows) {
      if (!result.ok) continue;
      const category = 'category' in result.row ? result.row.category.trim() : '';
      if (category === '') continue;
      const key = category.toLowerCase();
      const spellings = groups.get(key) ?? new Map<string, number>();
      spellings.set(category, (spellings.get(category) ?? 0) + 1);
      groups.set(key, spellings);
    }
    return [...groups.values()]
      .map((spellings) => {
        const [best] = [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        const total = [...spellings.values()].reduce((s, n) => s + n, 0);
        return { name: best?.[0] ?? '', total };
      })
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
      .map((c) => c.name);
  }

  /**
   * The Category and Method dropdowns of the tab's Table (found in Stage 7a: the spending tabs are Sheets Tables whose
   * C and D columns have type `DROPDOWN` with a `ONE_OF_LIST` rule; the cells themselves carry no data validation).
   * One `spreadsheets.get` limited to the tab, Tables' range and column properties only.
   */
  async readDropdownLists(tabKey: SpendingTabKey): Promise<DropdownLists> {
    const res = await this.call(tabKey, 'readDropdownLists', () =>
      this.api.get({
        spreadsheetId: this.opts.spreadsheetId,
        ranges: [this.range(tabKey, 'A1')],
        fields: 'sheets(tables(range,columnProperties(columnIndex,columnType,dataValidationRule)))',
      }),
    );
    const tables = res.data.sheets?.[0]?.tables ?? [];
    return { category: dropdownListOf(tables, CATEGORY_COLUMN), method: dropdownListOf(tables, METHOD_COLUMN) };
  }

  /**
   * Column A of the "Grocery stores tracked" tab (issue #43), as displayed, in one `values.get`. Read-only: the tab is
   * never written. A1 must be exactly `Store Name`. Names are trimmed, blanks and repeats dropped (`cleanStoreList`).
   */
  async readGroceryStores(): Promise<GroceryStoresRead> {
    const title = this.opts.groceryStoresTitle;
    if (title === undefined) return { ok: false, reason: 'not_configured' };
    const res = await callGoogle('sheets', 'readGroceryStores', () =>
      this.api.values.get({
        spreadsheetId: this.opts.spreadsheetId,
        range: a1(title, `A1:A${MAX_GROCERY_STORES + 1}`),
        valueRenderOption: 'FORMATTED_VALUE',
        majorDimension: 'COLUMNS',
      }),
    );
    const column: unknown[] = res.data.values?.[0] ?? [];
    const [header, ...names] = column;
    if (header !== GROCERY_STORES_HEADER) return { ok: false, reason: 'header_mismatch' };
    return { ok: true, stores: cleanStoreList(names) };
  }
}

/** 0-based sheet columns of Category (C) and Method (D) on the spending tabs. */
const CATEGORY_COLUMN = 2;
const METHOD_COLUMN = 3;

/**
 * The dropdown options of sheet column `column` (0-based), from the tab's Tables. Only a Table whose range starts at
 * row 1 (its header row is the tab's header row, which every write checks) and covers the column counts; exactly one
 * must. Options keep the sheet's order; blanks and repeats are dropped. Pure and value-free on failure.
 */
export function dropdownListOf(tables: readonly sheets_v4.Schema$Table[], column: number): DropdownList {
  const covering = tables.filter((t) => {
    const r = t.range ?? {};
    const start = r.startColumnIndex ?? 0;
    // The API omits 0-valued indexes; an absent end means the range runs to the last column.
    return (r.startRowIndex ?? 0) === 0 && start <= column && (r.endColumnIndex == null || column < r.endColumnIndex);
  });
  const [table] = covering;
  if (!table) return { ok: false, reason: 'no_table' };
  if (covering.length > 1) return { ok: false, reason: 'several_tables' };
  const start = table.range?.startColumnIndex ?? 0;
  const props = (table.columnProperties ?? []).find((p) => start + (p.columnIndex ?? 0) === column);
  if (props?.columnType !== 'DROPDOWN') return { ok: false, reason: 'not_dropdown' };
  const condition = props.dataValidationRule?.condition;
  if (condition?.type !== 'ONE_OF_LIST') return { ok: false, reason: 'rule_type' };
  const options: string[] = [];
  for (const v of condition.values ?? []) {
    const option = v.userEnteredValue;
    if (typeof option === 'string' && option.trim() !== '' && !options.includes(option)) options.push(option);
  }
  return options.length > 0 ? { ok: true, options } : { ok: false, reason: 'empty_list' };
}

/** A Sheets client authorized as the service account. */
export function createSheetsClient(key: ServiceAccountKey, opts: GoogleClientOptions = {}): sheets_v4.Sheets {
  const auth = new JWT({ email: key.client_email, key: key.private_key, scopes: [SHEETS_SCOPE], ...authOptions(opts) });
  return sheets({ version: 'v4', auth, ...clientOptions(opts) });
}

/** Tab key → configured tab title. */
export function tabTitlesOf(config: SheetsConfig): Readonly<Record<TabKey, string>> {
  return {
    spending: config.TAB_SPENDING_TITLE,
    partner_spending: config.TAB_PARTNER_SPENDING_TITLE,
    calcio: config.TAB_CALCIO_TITLE,
    mfa_money: config.TAB_MFA_MONEY_TITLE,
  };
}

/** The Sheets adapter for `BUDGET_SPREADSHEET_ID`, from config (the key's JSON, or reads the key file). */
export function createSheetsAdapter(config: SheetsConfig, opts: GoogleClientOptions = {}): SheetsAdapter {
  const key = loadServiceAccountKey(config);
  return new SheetsAdapter({
    client: createSheetsClient(key, opts),
    spreadsheetId: config.BUDGET_SPREADSHEET_ID,
    titles: tabTitlesOf(config),
    mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS,
    groceryStoresTitle: config.TAB_GROCERY_STORES_TITLE,
  });
}
