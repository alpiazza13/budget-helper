/**
 * Sheets adapter (`SheetPort`, DESIGN §10, ARCHITECTURE §3) for the budget spreadsheet, as the service account
 * (Editor on that one spreadsheet only). Tab titles come from config; code uses tab keys.
 *
 * Write safety (CLAUDE.md rule 6): only columns A–F are ever written, every write first checks the tab's header row
 * (cached per adapter instance once it matched), `writeRow` refuses a row that already has content, and the next row
 * comes from column A (never `values.append`: summary formulas sit to the right of the data).
 *
 * Reads use one `spreadsheets.get` with grid data, which returns each cell's value (`effectiveValue`: dates as
 * serials, prices with all their cents) AND its displayed text (`formattedValue`: a typed `11/17` period stays
 * `11/17`) from the same snapshot; `sheetValuesToRow` needs both.
 *
 * URLs and Google's error messages contain the tab title (the partner's is private): neither is ever logged or put
 * in an error (`errors.ts`).
 */
import type { SheetColumn, SheetPort, SheetRowRead } from '@budget-helper/app-services';
import { GoogleApiError, RowNotEmptyError, SchemaMismatchError } from '@budget-helper/app-services';
import type { SpendingTabKey, TabKey } from '@budget-helper/contracts';
import { headersMatch, rowToSheetValues, sheetValuesToRow, textCell, type RowFor } from '@budget-helper/domain';
import { sheets, type sheets_v4 } from '@googleapis/sheets';
import { JWT } from 'google-auth-library';
import type { SheetsConfig } from '../config.js';
import { authOptions, callGoogle, clientOptions, type GoogleClientOptions } from './errors.js';
import { readServiceAccountKeyFile, type ServiceAccountKey } from './service-account.js';

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

/** Rows the category vocabulary is drawn from (DESIGN §12: "distinct Category values in recent rows"). */
export const VOCAB_ROWS = 500;
/** Upper bound for one `readRows` call, so a typo can't request the whole sheet. */
export const MAX_READ_ROWS = 5000;

const COLUMNS: readonly SheetColumn[] = ['A', 'B', 'C', 'D', 'E', 'F'];

export interface SheetsAdapterOptions {
  client: sheets_v4.Sheets;
  spreadsheetId: string;
  /** The tab title for each tab key (`TAB_*_TITLE`). */
  titles: Readonly<Record<TabKey, string>>;
}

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

  constructor(private readonly opts: SheetsAdapterOptions) {
    this.api = opts.client.spreadsheets;
  }

  private range(tabKey: TabKey, range: string): string {
    return a1(this.opts.titles[tabKey], range);
  }

  async readHeader(tabKey: TabKey): Promise<string[]> {
    const res = await callGoogle('sheets', 'readHeader', () =>
      this.api.values.get({
        spreadsheetId: this.opts.spreadsheetId,
        range: this.range(tabKey, 'A1:F1'),
        valueRenderOption: 'FORMATTED_VALUE',
      }),
    );
    return (res.data.values?.[0] ?? []).map((v) => String(v));
  }

  private async assertHeader(tabKey: TabKey): Promise<void> {
    if (this.checkedHeaders.has(tabKey)) return;
    if (!headersMatch(tabKey, await this.readHeader(tabKey))) throw new SchemaMismatchError(tabKey);
    this.checkedHeaders.add(tabKey);
  }

  async readRows<K extends TabKey>(tabKey: K, range: { fromRow: number; toRow: number }): Promise<SheetRowRead<K>[]> {
    const { fromRow, toRow } = range;
    assertRowNumber(fromRow);
    if (!Number.isSafeInteger(toRow) || toRow < fromRow || toRow - fromRow >= MAX_READ_ROWS) {
      throw new RangeError(`toRow must be >= fromRow and the range at most ${MAX_READ_ROWS} rows`);
    }
    const res = await callGoogle('sheets', 'readRows', () =>
      this.api.get({
        spreadsheetId: this.opts.spreadsheetId,
        ranges: [this.range(tabKey, `A${fromRow}:F${toRow}`)],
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
      const values = COLUMNS.map((_, c) => cellValue(cells[c]));
      const formatted = COLUMNS.map((_, c) => cells[c]?.formattedValue ?? undefined);
      const result = sheetValuesToRow(tabKey, values, formatted);
      if (!result.ok && result.reason === 'empty') return;
      rows.push({ rowNumber: firstRow + i, result });
    });
    return rows;
  }

  async findNextEmptyRow(tabKey: TabKey): Promise<number> {
    const res = await callGoogle('sheets', 'findNextEmptyRow', () =>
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

  async writeRow<K extends TabKey>(tabKey: K, rowNumber: number, row: RowFor<K>): Promise<void> {
    assertRowNumber(rowNumber);
    const values = rowToSheetValues(tabKey, row);
    await this.assertHeader(tabKey);
    const target = this.range(tabKey, `A${rowNumber}:F${rowNumber}`);

    const existing = await callGoogle('sheets', 'writeRow.check', () =>
      this.api.values.get({
        spreadsheetId: this.opts.spreadsheetId,
        range: target,
        valueRenderOption: 'FORMATTED_VALUE',
      }),
    );
    if ((existing.data.values?.[0] ?? []).some(nonBlank)) throw new RowNotEmptyError(tabKey, rowNumber);

    const res = await callGoogle('sheets', 'writeRow', () =>
      this.api.values.update({
        spreadsheetId: this.opts.spreadsheetId,
        range: target,
        valueInputOption: 'USER_ENTERED',
        requestBody: { range: target, majorDimension: 'ROWS', values: [values] },
      }),
    );
    if (res.data.updatedRows !== 1) throw new GoogleApiError('sheets', 'writeRow', res.status, 'UNEXPECTED_UPDATE');
  }

  async writeCell(tabKey: TabKey, rowNumber: number, column: SheetColumn, value: number | string): Promise<void> {
    assertRowNumber(rowNumber);
    if (!COLUMNS.includes(column)) throw new RangeError('column must be A-F');
    if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('value must be a finite number');
    // Clearing cells isn't a v1 operation (and its update count is unverified); refuse rather than guess.
    if (value === '') throw new RangeError('value must not be empty');
    const cell = typeof value === 'string' ? textCell(value) : value;
    await this.assertHeader(tabKey);
    const target = this.range(tabKey, `${column}${rowNumber}`);
    const res = await callGoogle('sheets', 'writeCell', () =>
      this.api.values.update({
        spreadsheetId: this.opts.spreadsheetId,
        range: target,
        valueInputOption: 'USER_ENTERED',
        requestBody: { range: target, majorDimension: 'ROWS', values: [[cell]] },
      }),
    );
    if (res.data.updatedCells !== 1) throw new GoogleApiError('sheets', 'writeCell', res.status, 'UNEXPECTED_UPDATE');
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
}

/** A Sheets client authorized as the service account. */
export function createSheetsClient(key: ServiceAccountKey, opts: GoogleClientOptions = {}): sheets_v4.Sheets {
  const auth = new JWT({ email: key.client_email, key: key.private_key, scopes: [SHEETS_SCOPE], ...authOptions(opts) });
  return sheets({ version: 'v4', auth, ...clientOptions(opts) });
}

/** The Sheets adapter for `BUDGET_SPREADSHEET_ID`, from config (reads the key file). */
export function createSheetsAdapter(config: SheetsConfig, opts: GoogleClientOptions = {}): SheetsAdapter {
  const key = readServiceAccountKeyFile(config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE);
  return new SheetsAdapter({
    client: createSheetsClient(key, opts),
    spreadsheetId: config.BUDGET_SPREADSHEET_ID,
    titles: {
      spending: config.TAB_SPENDING_TITLE,
      partner_spending: config.TAB_PARTNER_SPENDING_TITLE,
      calcio: config.TAB_CALCIO_TITLE,
    },
  });
}
