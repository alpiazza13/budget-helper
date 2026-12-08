/**
 * Live Sheets tests (`pnpm test:live`, LIVE_TESTS=1). Run against the DEV spreadsheet only (CLAUDE.md rule 3):
 * - abort unless the spreadsheet's title contains "(dev)" (SETUP §1 names the copy `Budget (dev)`);
 * - all writes go to throwaway tabs `bh-live-<ulid>` (and `…-mfa`, with the MFA headers), created here and deleted
 *   afterwards;
 * - the real tabs are only read (header check).
 * Assertions compare booleans and synthetic values only: no sheet content or tab title is printed.
 */
import { RowNotEmptyError, SchemaMismatchError } from '@budget-helper/app-services';
import type { MfaMoneyRow, SpendingRow, TabKey } from '@budget-helper/contracts';
import { headersMatch, TABS, tabHeaders } from '@budget-helper/domain';
import type { sheets_v4 } from '@googleapis/sheets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSheetsConfig, type SheetsConfig } from '../config.js';
import { newId } from '../ids.js';
import { callGoogle } from './errors.js';
import { REPO_ROOT, liveEnv } from './live-env.js';
import { loadServiceAccountKey } from './service-account.js';
import { a1, createSheetsClient, SheetsAdapter } from './sheets-adapter.js';

let config: SheetsConfig;
let client: sheets_v4.Sheets;
let spreadsheetId: string;
const scratch = `bh-live-${newId()}`;
let scratchSheetId: number | undefined;
let scratchMfaSheetId: number | undefined;

const realTitles = (): Record<TabKey, string> => ({
  spending: config.TAB_SPENDING_TITLE,
  partner_spending: config.TAB_PARTNER_SPENDING_TITLE,
  calcio: config.TAB_CALCIO_TITLE,
  mfa_money: config.TAB_MFA_MONEY_TITLE,
});
/** A second throwaway tab with the MFA headers (A–H), so `mfa_money` writes have somewhere safe to go. */
const scratchMfa = `${scratch}-mfa`;
const scratchAdapter = () =>
  new SheetsAdapter({
    client,
    spreadsheetId,
    titles: { spending: scratch, partner_spending: scratch, calcio: scratch, mfa_money: scratchMfa },
    mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS,
  });
const realAdapter = () =>
  new SheetsAdapter({ client, spreadsheetId, titles: realTitles(), mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS });

/*
 * Test-only raw access to the scratch tab (bypasses the adapter on purpose, e.g. to "type by hand"). Every direct
 * client call goes through callGoogle too, so a failure can't print the spreadsheet ID or a request (ADR-0016).
 */
async function put(range: string, values: unknown[][], valueInputOption: 'RAW' | 'USER_ENTERED') {
  await callGoogle('sheets', 'live.put', () =>
    client.spreadsheets.values.update({
      spreadsheetId,
      range: a1(scratch, range),
      valueInputOption,
      requestBody: { values },
    }),
  );
}
async function getUnformatted(range: string): Promise<unknown[][]> {
  const res = await callGoogle('sheets', 'live.get', () =>
    client.spreadsheets.values.get({
      spreadsheetId,
      range: a1(scratch, range),
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'SERIAL_NUMBER',
    }),
  );
  return res.data.values ?? [];
}
async function batchUpdate(operation: string, requests: sheets_v4.Schema$Request[]) {
  return callGoogle('sheets', `live.${operation}`, () =>
    client.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }),
  );
}

beforeAll(async () => {
  config = loadSheetsConfig(liveEnv());
  spreadsheetId = config.BUDGET_SPREADSHEET_ID;
  client = createSheetsClient(loadServiceAccountKey(config, REPO_ROOT));

  const meta = await callGoogle('sheets', 'live.title', () =>
    client.spreadsheets.get({ spreadsheetId, fields: 'properties.title' }),
  );
  if (!meta.data.properties?.title?.includes('(dev)')) {
    throw new Error(
      'BUDGET_SPREADSHEET_ID is not the dev copy (its title has no "(dev)"): refusing to run live tests.',
    );
  }
  const added = await batchUpdate('addSheet', [
    { addSheet: { properties: { title: scratch } } },
    { addSheet: { properties: { title: scratchMfa } } },
  ]);
  scratchSheetId = added.data.replies?.[0]?.addSheet?.properties?.sheetId ?? undefined;
  scratchMfaSheetId = added.data.replies?.[1]?.addSheet?.properties?.sheetId ?? undefined;
  await put('A1:F1', [[...TABS.spending.headers]], 'RAW');
  await callGoogle('sheets', 'live.put', () =>
    client.spreadsheets.values.update({
      spreadsheetId,
      range: a1(scratchMfa, 'A1:H1'),
      valueInputOption: 'RAW',
      requestBody: { values: [[...(tabHeaders('mfa_money', config.MFA_MONEY_OWES_HEADERS) ?? [])]] },
    }),
  );
}, 60_000);

afterAll(async () => {
  const ids = [scratchSheetId, scratchMfaSheetId].filter((id): id is number => id !== undefined);
  if (ids.length === 0) return;
  await batchUpdate(
    'deleteSheet',
    ids.map((sheetId) => ({ deleteSheet: { sheetId } })),
  );
}, 60_000);

describe('Sheets adapter, live (dev spreadsheet)', () => {
  it('the dev copy’s real tabs have the registry headers (read-only)', async () => {
    const sheets = realAdapter();
    for (const tabKey of ['spending', 'partner_spending', 'calcio', 'mfa_money'] as const) {
      const matches = headersMatch(tabKey, await sheets.readHeader(tabKey), config.MFA_MONEY_OWES_HEADERS);
      expect({ tabKey, matches }).toEqual({ tabKey, matches: true });
    }
    expect((await sheets.readCategoryVocab('spending')).length).toBeGreaterThan(0);
  });

  it('reads the real spending tabs’ Category and Method dropdowns (read-only; counts only)', async () => {
    const sheets = realAdapter();
    for (const tabKey of ['spending', 'partner_spending'] as const) {
      const lists = await sheets.readDropdownLists(tabKey);
      const summary = (l: typeof lists.category) => (l.ok ? { ok: true, some: l.options.length > 0 } : l);
      expect({ tabKey, category: summary(lists.category), method: summary(lists.method) }).toEqual({
        tabKey,
        category: { ok: true, some: true },
        method: { ok: true, some: true },
      });
    }
  });

  it('reads the Grocery stores tracked list (read-only; counts only; issue #43)', async () => {
    if (config.TAB_GROCERY_STORES_TITLE === undefined) return; // the list is off: nothing to read
    const sheets = new SheetsAdapter({
      client,
      spreadsheetId,
      titles: realTitles(),
      mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS,
      groceryStoresTitle: config.TAB_GROCERY_STORES_TITLE,
    });
    const read = await sheets.readGroceryStores();
    expect(read.ok ? { ok: true, some: read.stores.length > 0 } : read).toEqual({ ok: true, some: true });
  });

  it('writes a row as real date + number + plain text, and reads it back exactly (ARCHITECTURE §3)', async () => {
    const sheets = scratchAdapter();
    expect(await sheets.findNextEmptyRow('spending')).toBe(2);
    const row: SpendingRow = {
      date: '2026-11-20',
      description: '=1+1',
      category: '3/4',
      method: "'Tis",
      priceCents: 1234,
      period: 'Mar 5',
    };
    await sheets.writeRow('spending', 2, row);

    const [read] = await sheets.readRows('spending', { fromRow: 2, toRow: 2 });
    expect(read).toEqual({ rowNumber: 2, result: { ok: true, row } });
    // The date and price are real values (a serial and a number) that SUM and date math use; text stayed text.
    const [[date, description, category, method, price, period] = []] = await getUnformatted('A2:F2');
    expect(typeof date).toBe('number');
    expect(price).toBe(12.34);
    expect([description, category, method, period]).toEqual(['=1+1', '3/4', "'Tis", 'Mar 5']);
  });

  it('a hand-typed 11/17 period (which Sheets turns into a date) reads back as 11/17', async () => {
    await put('A3:F3', [['11/21/2026', 'Typed', 'Groceries', 'Card', '8', '11/17']], 'USER_ENTERED');
    const [[, , , , , periodValue] = []] = await getUnformatted('A3:F3');
    expect(typeof periodValue).toBe('number'); // the case worth testing: Sheets did make it a date
    const [read] = await scratchAdapter().readRows('spending', { fromRow: 3, toRow: 3 });
    expect(read?.result.ok && read.result.row.period).toBe('11/17');
  });

  it('finds the next row from column A, refuses non-empty rows, writes single cells and reads the vocab', async () => {
    const sheets = scratchAdapter();
    expect(await sheets.findNextEmptyRow('spending')).toBe(4);
    await expect(
      sheets.writeRow('spending', 3, {
        date: '2026-11-22',
        description: 'x',
        category: 'x',
        method: 'x',
        priceCents: 1,
      }),
    ).rejects.toBeInstanceOf(RowNotEmptyError);

    await sheets.writeCell('spending', 2, 'E', 10.5);
    const [read] = await sheets.readRows('spending', { fromRow: 2, toRow: 2 });
    expect(read?.result.ok && read.result.row.priceCents).toBe(1050);

    // Plain words are written without the apostrophe (fix-sheet-text-quote) and still stay text. The
    // forced-text marker isn't visible through the API, so the dropdown chip is checked by eye (LOCAL_DEV).
    await sheets.writeCell('spending', 2, 'B', 'Corner Deli');
    await sheets.writeCell('spending', 2, 'D', 'Venmo');
    const [[, description, , method] = []] = await getUnformatted('A2:F2');
    expect([description, method]).toEqual(['Corner Deli', 'Venmo']);

    expect(await sheets.readCategoryVocab('spending')).toEqual(['3/4', 'Groceries']);
  });

  it('refuses to write once the header no longer matches', async () => {
    await put('F1', [['period']], 'RAW');
    try {
      await expect(scratchAdapter().writeCell('spending', 2, 'E', 9)).rejects.toBeInstanceOf(SchemaMismatchError);
    } finally {
      await put('F1', [['Period']], 'RAW');
    }
  });

  it('appends into a full tab: adds the row past the grid, with the last row’s formatting', async () => {
    // Never fall back to another sheet ID: that would resize a real tab of the dev copy.
    const sheetId = scratchSheetId;
    if (sheetId === undefined) throw new Error('scratch tab was not created');
    const sheets = scratchAdapter();
    const next = await sheets.findNextEmptyRow('spending');
    // Give the last data row a currency Price, then shrink the tab so that row is the grid's last: no spare rows.
    await batchUpdate('format', [
      {
        repeatCell: {
          range: { sheetId, startRowIndex: next - 2, endRowIndex: next - 1, startColumnIndex: 4, endColumnIndex: 5 },
          cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: '"$"#,##0.00' } } },
          fields: 'userEnteredFormat.numberFormat',
        },
      },
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { rowCount: next - 1 } },
          fields: 'gridProperties.rowCount',
        },
      },
    ]);
    const row: SpendingRow = {
      date: '2026-11-23',
      description: 'Past grid',
      category: 'c',
      method: 'm',
      priceCents: 5,
    };
    await sheets.writeRow('spending', next, row);
    const [read] = await sheets.readRows('spending', { fromRow: next, toRow: next });
    expect(read).toEqual({ rowNumber: next, result: { ok: true, row } });
    // The added row inherited the currency format from the row above.
    const formatted = await callGoogle('sheets', 'live.get', () =>
      client.spreadsheets.values.get({
        spreadsheetId,
        range: a1(scratch, `E${next}`),
        valueRenderOption: 'FORMATTED_VALUE',
      }),
    );
    expect(formatted.data.values?.[0]?.[0]).toBe('$0.05');
  });

  it('writes an MFA money row across A–H and reads it back exactly (ADR-0032; throwaway tab)', async () => {
    const sheets = scratchAdapter();
    const row: MfaMoneyRow = {
      item: 'Live paint 3/4',
      date: '2026-11-23',
      priceCents: 1001,
      whoPaid: 'Live payer',
      owesCents: [333, -333, null],
      notes: 'live note',
    };
    const next = await sheets.findNextEmptyRow('mfa_money');
    await sheets.writeRow('mfa_money', next, row);
    const [read] = await sheets.readRows('mfa_money', { fromRow: next, toRow: next });
    expect(read).toEqual({ rowNumber: next, result: { ok: true, row } });
    await expect(sheets.writeRow('mfa_money', next, row)).rejects.toBeInstanceOf(RowNotEmptyError);
  });
});
