import { GoogleApiError, RowNotEmptyError, SchemaMismatchError, testing } from '@budget-helper/app-services';
import type { MfaMoneyRow, SpendingRow } from '@budget-helper/contracts';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { apiError, fakeGoogle, type FakeCall, type FakeRoute } from './fake-google.js';
import {
  loadServiceAccountKey,
  parseServiceAccountKey,
  readServiceAccountKeyFile,
  ServiceAccountKeyError,
} from './service-account.js';
import { a1, createSheetsAdapter, createSheetsClient, SheetsAdapter } from './sheets-adapter.js';

// A throwaway key generated per run: synthetic, never a real credential.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const key = {
  type: 'service_account' as const,
  client_email: 'sheets@project.iam.gserviceaccount.com',
  private_key: privateKey,
};

const titles = { spending: 'Spending', partner_spending: "Partner's Tab", calcio: 'calcio', mfa_money: 'mfa money' };
const SPENDING_HEADER = ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'];
const WRONG_HEADER = ['Date', 'Description', 'Category', 'Method', 'Price', 'period'];
const OWES = testing.TEST_MFA_OWES_HEADERS;
const MFA_HEADER = ['Item', 'Date', 'Price', 'Who Paid', ...OWES, 'notes'];

const adapter = (routes: FakeRoute[]) => {
  const fake = fakeGoogle(routes);
  const client = createSheetsClient(key, { fetchImplementation: fake.fetch, retries: 0 });
  return { sheets: new SheetsAdapter({ client, spreadsheetId: 'SHEET', titles, mfaOwesHeaders: OWES }), ...fake };
};

/** A quoted tab title in A1 notation (`'It''s'`). */
const TITLE = "'(?:[^']|'')*'";
const header = (values = SPENDING_HEADER): FakeRoute => ({
  path: new RegExp(`/values/${TITLE}!A1:F1\\?`),
  body: { values: [values] },
});
const emptyRow = (n: number): FakeRoute => ({ path: new RegExp(`/values/${TITLE}!A${n}:F${n}\\?`), body: {} });
const updated = (cells = 6): FakeRoute => ({
  method: 'PUT',
  path: /\/values\/.*valueInputOption=USER_ENTERED/,
  body: { updatedRows: 1, updatedColumns: cells, updatedCells: cells },
});

const row: SpendingRow = {
  date: '2026-11-20',
  description: '=HYPERLINK("x")',
  category: 'Restaurants',
  method: 'Credit Card',
  priceCents: 1250,
  period: '3/4',
};

/** One cell of grid data. */
const cell = (effectiveValue: Record<string, unknown> | undefined, formattedValue?: string) => ({
  ...(effectiveValue ? { effectiveValue } : {}),
  ...(formattedValue === undefined ? {} : { formattedValue }),
});
const n = (v: number, f = String(v)) => cell({ numberValue: v }, f);
const s = (v: string) => cell({ stringValue: v }, v);

const gridRoute = (startRow: number, rowData: unknown[]): FakeRoute => ({
  path: /\/spreadsheets\/SHEET\?/,
  body: { sheets: [{ data: [{ startRow, rowData }] }] },
});

const target = (c: FakeCall | undefined) => (c ? decodeURIComponent(c.url.pathname) : '');

describe('a1', () => {
  it('always quotes the tab title and doubles apostrophes', () => {
    expect(a1('Spending', 'A1:F1')).toBe("'Spending'!A1:F1");
    expect(a1("Partner's Tab", 'A2')).toBe("'Partner''s Tab'!A2");
  });
});

describe('service account', () => {
  it('signs an RS256 JWT for the spreadsheets scope and reuses the access token', async () => {
    const { sheets, tokenRequests } = adapter([header(), header()]);
    await sheets.readHeader('spending');
    await sheets.readHeader('spending');
    expect(tokenRequests).toHaveLength(1);
    const body = tokenRequests[0]?.body as Record<string, string>;
    expect(body.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, p, sig] = (body.assertion ?? '').split('.');
    const claims = JSON.parse(Buffer.from(p ?? '', 'base64url').toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets' });
    const signed = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig ?? '', 'base64url'));
    expect(signed).toBe(true);
  });

  it('rejects malformed key JSON without echoing it', () => {
    expect(() => parseServiceAccountKey('{"private_key": "Sentinel')).toThrow('service-account key is not valid JSON');
    let err: unknown;
    try {
      parseServiceAccountKey(JSON.stringify({ type: 'service_account', client_email: 'Sentinel', private_key: 'x' }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceAccountKeyError);
    expect((err as Error).message).toBe(
      'service-account key is missing or has invalid fields: client_email, private_key',
    );
  });

  describe('key file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bh-sa-'));
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('reads a key file and builds the adapter from config', () => {
      const file = join(dir, 'sa.json');
      writeFileSync(file, JSON.stringify({ ...key, project_id: 'p' }), { mode: 0o600 });
      expect(readServiceAccountKeyFile(file).client_email).toBe(key.client_email);
      const built = createSheetsAdapter({
        GOOGLE_SERVICE_ACCOUNT_KEY_FILE: file,
        BUDGET_SPREADSHEET_ID: 'SheetId_0123456789abcdef',
        TAB_SPENDING_TITLE: 'Spending',
        TAB_PARTNER_SPENDING_TITLE: 'Partner',
        TAB_CALCIO_TITLE: 'calcio',
        TAB_MFA_MONEY_TITLE: 'mfa money',
        MFA_MONEY_OWES_HEADERS: OWES,
      });
      expect(built).toBeInstanceOf(SheetsAdapter);
    });

    it('builds the adapter from the key JSON (AWS), without reading any file', () => {
      const built = createSheetsAdapter({
        GOOGLE_SERVICE_ACCOUNT_KEY_JSON: JSON.stringify(key),
        BUDGET_SPREADSHEET_ID: 'SheetId_0123456789abcdef',
        TAB_SPENDING_TITLE: 'Spending',
        TAB_PARTNER_SPENDING_TITLE: 'Partner',
        TAB_CALCIO_TITLE: 'calcio',
        TAB_MFA_MONEY_TITLE: 'mfa money',
        MFA_MONEY_OWES_HEADERS: OWES,
      });
      expect(built).toBeInstanceOf(SheetsAdapter);
      expect(loadServiceAccountKey({ GOOGLE_SERVICE_ACCOUNT_KEY_JSON: JSON.stringify(key) }).client_email).toBe(
        key.client_email,
      );
    });

    it('resolves a relative key file against baseDir, and needs one of the two keys', () => {
      writeFileSync(join(dir, 'rel.json'), JSON.stringify(key), { mode: 0o600 });
      expect(loadServiceAccountKey({ GOOGLE_SERVICE_ACCOUNT_KEY_FILE: 'rel.json' }, dir).client_email).toBe(
        key.client_email,
      );
      expect(() => loadServiceAccountKey({})).toThrow(ServiceAccountKeyError);
    });

    it('names only the error code for a missing file', () => {
      expect(() => readServiceAccountKeyFile(join(dir, 'missing.json'))).toThrow(
        'cannot read GOOGLE_SERVICE_ACCOUNT_KEY_FILE (ENOENT); see docs/SETUP.md §2.7',
      );
    });
  });
});

describe('SheetsAdapter', () => {
  it('reads the header row as displayed, from the configured tab title', async () => {
    const { sheets, calls } = adapter([header([...SPENDING_HEADER, 'Parent Category'].slice(0, 6))]);
    expect(await sheets.readHeader('partner_spending')).toEqual(SPENDING_HEADER);
    expect(target(calls[0])).toBe("/v4/spreadsheets/SHEET/values/'Partner''s Tab'!A1:F1");
    expect(calls[0]?.url.searchParams.get('valueRenderOption')).toBe('FORMATTED_VALUE');
  });

  describe('readRows', () => {
    it('reads values and displayed text in one request and skips empty rows', async () => {
      const { sheets, calls } = adapter([
        gridRoute(9, [
          // 11/20/2026 as a date serial; the price format hides cents; a hand-typed period that Sheets made a date.
          {
            values: [
              n(46346, '11/20/2026'),
              s('Dinner'),
              s('Restaurants'),
              s('Venmo'),
              n(12.5, '$13'),
              n(46343, '11/17'),
            ],
          },
          {},
          { values: [cell(undefined, ''), s('no date')] },
          { values: [n(46347, '11/21/2026'), s('Lunch'), cell(undefined), cell(undefined), n(8)] },
        ]),
      ]);
      const rows = await sheets.readRows('spending', { fromRow: 10, toRow: 20 });
      expect(rows).toEqual([
        {
          rowNumber: 10,
          result: {
            ok: true,
            row: {
              date: '2026-11-20',
              description: 'Dinner',
              category: 'Restaurants',
              method: 'Venmo',
              priceCents: 1250,
              period: '11/17',
            },
          },
        },
        { rowNumber: 12, result: { ok: false, reason: 'invalid_date' } },
        {
          rowNumber: 13,
          result: {
            ok: true,
            row: { date: '2026-11-21', description: 'Lunch', category: '', method: '', priceCents: 800 },
          },
        },
      ]);
      const params = calls[0]?.url.searchParams;
      expect(calls).toHaveLength(1);
      expect(params?.get('ranges')).toBe("'Spending'!A10:F20");
      expect(params?.get('includeGridData')).toBe('true');
      expect(params?.get('fields')).toContain('effectiveValue,formattedValue');
    });

    it('counts from the requested row when Sheets omits startRow, and returns [] for an empty range', async () => {
      const { sheets } = adapter([
        {
          path: /\/spreadsheets\/SHEET\?/,
          body: { sheets: [{ data: [{ rowData: [{ values: [n(46346), s('x'), s('c'), s('m'), n(1)] }] }] }] },
        },
        { path: /\/spreadsheets\/SHEET\?/, body: { sheets: [{ data: [{}] }] } },
      ]);
      expect((await sheets.readRows('spending', { fromRow: 2, toRow: 2 }))[0]?.rowNumber).toBe(2);
      expect(await sheets.readRows('spending', { fromRow: 2, toRow: 9 })).toEqual([]);
    });

    it('treats error cells (#REF!) as missing values and booleans as text', async () => {
      const ref = cell({ errorValue: { type: 'REF', message: 'x' } }, '#REF!');
      const { sheets } = adapter([
        gridRoute(1, [
          { values: [n(46346), s('x'), s('c'), s('m'), ref] },
          { values: [ref, s('x'), s('c'), s('m'), n(1)] },
          { values: [n(46346), cell({ boolValue: true }, 'TRUE'), s('c'), s('m'), n(1)] },
        ]),
      ]);
      const rows = await sheets.readRows('spending', { fromRow: 2, toRow: 4 });
      expect(rows.map((r) => (r.result.ok ? r.result.row.description : r.result.reason))).toEqual([
        'invalid_price',
        'invalid_date',
        'TRUE',
      ]);
    });

    it('rejects ranges that include the header, are reversed, or are huge, without a request', async () => {
      const { sheets, calls } = adapter([]);
      await expect(sheets.readRows('spending', { fromRow: 1, toRow: 5 })).rejects.toThrow(RangeError);
      await expect(sheets.readRows('spending', { fromRow: 5, toRow: 4 })).rejects.toThrow(RangeError);
      await expect(sheets.readRows('spending', { fromRow: 2, toRow: 6000 })).rejects.toThrow(RangeError);
      expect(calls).toHaveLength(0);
    });
  });

  describe('findNextEmptyRow', () => {
    it('is the row after the last non-empty cell in column A, gaps included', async () => {
      const { sheets, calls } = adapter([
        { path: /!A:A\?/, body: { values: [['Date'], ['11/1/2026'], [], ['11/3/2026']] } },
      ]);
      expect(await sheets.findNextEmptyRow('spending')).toBe(5);
      expect(target(calls[0])).toBe("/v4/spreadsheets/SHEET/values/'Spending'!A:A");
    });

    it('is 2 for a tab with only a header, or nothing at all', async () => {
      const { sheets } = adapter([
        { path: /!A:A\?/, body: { values: [['Date']] } },
        { path: /!A:A\?/, body: {} },
      ]);
      expect(await sheets.findNextEmptyRow('calcio')).toBe(2);
      expect(await sheets.findNextEmptyRow('calcio')).toBe(2);
    });
  });

  describe('writeRow', () => {
    it('checks the header, checks the row is empty, then writes A–F with USER_ENTERED and plain-text cells', async () => {
      const { sheets, calls, pending } = adapter([header(), emptyRow(42), updated(), emptyRow(43), updated()]);
      await sheets.writeRow('spending', 42, row);
      expect(calls.map(target).slice(0, 2)).toEqual([
        "/v4/spreadsheets/SHEET/values/'Spending'!A1:F1",
        "/v4/spreadsheets/SHEET/values/'Spending'!A42:F42",
      ]);
      const put = calls[2];
      expect(put?.method).toBe('PUT');
      expect(target(put)).toBe("/v4/spreadsheets/SHEET/values/'Spending'!A42:F42");
      expect(put?.body).toEqual({
        range: "'Spending'!A42:F42",
        majorDimension: 'ROWS',
        values: [['11/20/2026', '\'=HYPERLINK("x")', 'Restaurants', 'Credit Card', 12.5, "'3/4"]],
      });
      // The header matched once; the next write doesn't re-read it.
      await sheets.writeRow('spending', 43, row);
      expect(calls.filter((c) => target(c).endsWith('A1:F1'))).toHaveLength(1);
      expect(pending).toEqual([]);
    });

    it('refuses to write when the header does not match (schema_mismatch), and re-checks next time', async () => {
      const { sheets, calls, pending } = adapter([header(WRONG_HEADER), header(), emptyRow(42), updated()]);
      await expect(sheets.writeRow('spending', 42, row)).rejects.toBeInstanceOf(SchemaMismatchError);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      // A mismatch isn't cached: once the header is fixed, the same adapter writes.
      await sheets.writeRow('spending', 42, row);
      expect(pending).toEqual([]);
    });

    it('refuses to overwrite a row that has content in any of A–F', async () => {
      const { sheets, calls } = adapter([
        header(),
        { path: /!A42:F42\?/, body: { values: [['', '', 'Typed by hand']] } },
      ]);
      const err: unknown = await sheets.writeRow('spending', 42, row).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RowNotEmptyError);
      expect(err).toMatchObject({ tabKey: 'spending', rowNumber: 42 });
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });

    it('never writes the header row, and validates the row before any request', async () => {
      const { sheets, calls } = adapter([]);
      await expect(sheets.writeRow('spending', 1, row)).rejects.toThrow(RangeError);
      await expect(sheets.writeRow('spending', 5, { ...row, category: '' })).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });

    describe('a full tab (the next row is past the grid)', () => {
      const pastGrid = (n: number): FakeRoute => ({
        path: new RegExp(`/values/${TITLE}!A${n}:F${n}\\?`),
        status: 400,
        body: apiError(400, 'INVALID_ARGUMENT', 'Range exceeds grid limits'),
      });
      const grid = (rowCount: number): FakeRoute => ({
        path: /\/spreadsheets\/SHEET\?.*fields=sheets\(properties\(sheetId/,
        body: { sheets: [{ properties: { sheetId: 77, gridProperties: { rowCount } } }] },
      });
      const grow: FakeRoute = { method: 'POST', path: /\/spreadsheets\/SHEET:batchUpdate$/, body: { replies: [{}] } };

      it('adds the missing blank row at the bottom, then writes', async () => {
        const { sheets, calls, pending } = adapter([header(), pastGrid(1001), grid(1000), grow, updated()]);
        await sheets.writeRow('spending', 1001, row);
        expect(pending).toEqual([]);
        const post = calls.find((c) => c.method === 'POST');
        // Inserted at the very end (0-based 1000..1001 = sheet row 1001), copying the last row's formatting.
        expect(post?.body).toEqual({
          requests: [
            {
              insertDimension: {
                range: { sheetId: 77, dimension: 'ROWS', startIndex: 1000, endIndex: 1001 },
                inheritFromBefore: true,
              },
            },
          ],
        });
        expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'PUT']);
      });

      it('refuses to add more than a few rows (the next row must be wrong)', async () => {
        const { sheets, calls } = adapter([header(), pastGrid(1500), grid(1000)]);
        await expect(sheets.writeRow('spending', 1500, row)).rejects.toThrow('500 rows past the end of the tab');
        expect(calls.some((c) => c.method !== 'GET')).toBe(false);
      });

      it('never grows on a 400 with another reason', async () => {
        const other: FakeRoute = {
          path: new RegExp(`/values/${TITLE}!A1001:F1001\\?`),
          status: 400,
          body: apiError(400, 'FAILED_PRECONDITION', 'x'),
        };
        const { sheets, calls } = adapter([header(), other]);
        await expect(sheets.writeRow('spending', 1001, row)).rejects.toMatchObject({ reason: 'FAILED_PRECONDITION' });
        expect(calls).toHaveLength(2);
      });

      it('passes on a 400 for a row inside the grid: that is a real error', async () => {
        const { sheets, calls } = adapter([header(), pastGrid(50), grid(1000)]);
        await expect(sheets.writeRow('spending', 50, row)).rejects.toMatchObject({ status: 400 });
        expect(calls.some((c) => c.method !== 'GET')).toBe(false);
      });
    });

    describe('the mfa money tab (A–H, ADR-0032)', () => {
      const mfaHeader = (values: string[] = MFA_HEADER): FakeRoute => ({
        path: new RegExp(`/values/${TITLE}!A1:H1\\?`),
        body: { values: [values] },
      });
      const mfaRow: MfaMoneyRow = {
        item: 'Paint',
        date: '2026-11-20',
        priceCents: 1000,
        whoPaid: 'First Last',
        owesCents: [333, -333, null],
      };

      it('checks A1:H1 against the configured owes headers, checks A–H is empty, then writes A–H', async () => {
        const { sheets, calls, pending } = adapter([
          mfaHeader(),
          { path: new RegExp(`/values/${TITLE}!A9:H9\\?`), body: {} },
          updated(8),
        ]);
        await sheets.writeRow('mfa_money', 9, mfaRow);
        expect(pending).toEqual([]);
        expect(calls.map(target)).toEqual([
          "/v4/spreadsheets/SHEET/values/'mfa money'!A1:H1",
          "/v4/spreadsheets/SHEET/values/'mfa money'!A9:H9",
          "/v4/spreadsheets/SHEET/values/'mfa money'!A9:H9",
        ]);
        // Real numbers for the money cells; a blank owes amount is an empty cell; nothing past H.
        expect(calls[2]?.body).toMatchObject({
          values: [['Paint', '11/20/2026', 10, 'First Last', 3.33, -3.33, '', '']],
        });
      });

      it('refuses when an owes header differs from the configured one, or the header stops at F', async () => {
        const swapped = ['Item', 'Date', 'Price', 'Who Paid', OWES[1], OWES[0], OWES[2], 'notes'];
        const { sheets, calls } = adapter([mfaHeader(swapped), mfaHeader(MFA_HEADER.slice(0, 6))]);
        await expect(sheets.writeRow('mfa_money', 9, mfaRow)).rejects.toBeInstanceOf(SchemaMismatchError);
        await expect(sheets.writeRow('mfa_money', 9, mfaRow)).rejects.toBeInstanceOf(SchemaMismatchError);
        expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      });

      it('refuses to overwrite a row with content only in G or H', async () => {
        const { sheets, calls } = adapter([
          mfaHeader(),
          { path: new RegExp(`/values/${TITLE}!A9:H9\\?`), body: { values: [['', '', '', '', '', '', '', 'a note']] } },
        ]);
        await expect(sheets.writeRow('mfa_money', 9, mfaRow)).rejects.toBeInstanceOf(RowNotEmptyError);
        expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      });

      it('reads A–H back into a row (blank owes cells are null)', async () => {
        const { sheets, calls } = adapter([
          gridRoute(1, [
            {
              values: [
                s('Paint'),
                n(46346, '11/20/2026'),
                n(10, '$10.00'),
                s('First Last'),
                n(3.33),
                n(-3.33),
                cell(undefined, ''),
                s('x'),
              ],
            },
          ]),
        ]);
        const rows = await sheets.readRows('mfa_money', { fromRow: 2, toRow: 2 });
        expect(rows).toEqual([{ rowNumber: 2, result: { ok: true, row: { ...mfaRow, notes: 'x' } } }]);
        expect(calls[0]?.url.searchParams.get('ranges')).toBe("'mfa money'!A2:H2");
      });

      it('the spending tabs still read and write A–F only', async () => {
        const { sheets, calls } = adapter([header(), emptyRow(42), updated()]);
        await sheets.writeRow('spending', 42, row);
        expect(calls.every((c) => !/!A\d*:H\d*/.test(target(c)))).toBe(true);
      });
    });

    it('fails if Sheets reports anything but one updated row', async () => {
      const { sheets } = adapter([
        header(),
        emptyRow(9),
        { method: 'PUT', path: /\/values\//, body: { updatedRows: 0 } },
      ]);
      await expect(sheets.writeRow('spending', 9, row)).rejects.toMatchObject({ reason: 'UNEXPECTED_UPDATE' });
    });
  });

  describe('writeCell', () => {
    it('writes one number or plain-text cell after the header check', async () => {
      const { sheets, calls, pending } = adapter([header(), updated(1), updated(1), updated(1)]);
      await sheets.writeCell('spending', 7, 'E', 21.25);
      await sheets.writeCell('spending', 7, 'B', '=1+1');
      await sheets.writeCell('spending', 7, 'D', 'Venmo');
      expect(target(calls[0])).toBe("/v4/spreadsheets/SHEET/values/'Spending'!A1:F1");
      expect(pending).toEqual([]);
      const puts = calls.filter((c) => c.method === 'PUT');
      expect(puts.map(target)).toEqual([
        "/v4/spreadsheets/SHEET/values/'Spending'!E7",
        "/v4/spreadsheets/SHEET/values/'Spending'!B7",
        "/v4/spreadsheets/SHEET/values/'Spending'!D7",
      ]);
      // A formula is forced to text; a plain word is written as is (no marker, so a dropdown takes it).
      expect(puts.map((c) => (c.body as { values: unknown }).values)).toEqual([[[21.25]], [["'=1+1"]], [['Venmo']]]);
    });

    it('refuses to write when the header does not match', async () => {
      const { sheets, calls } = adapter([header(WRONG_HEADER)]);
      await expect(sheets.writeCell('spending', 7, 'E', 21.25)).rejects.toBeInstanceOf(SchemaMismatchError);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });

    it('only writes non-empty values to columns A–F of data rows', async () => {
      const { sheets, calls } = adapter([]);
      await expect(sheets.writeCell('spending', 7, 'H' as 'A', 1)).rejects.toThrow(RangeError);
      await expect(sheets.writeCell('spending', 1, 'E', 1)).rejects.toThrow(RangeError);
      await expect(sheets.writeCell('spending', 7, 'E', Number.NaN)).rejects.toThrow(RangeError);
      await expect(sheets.writeCell('spending', 7, 'F', '')).rejects.toThrow(RangeError);
      expect(calls).toHaveLength(0);
    });
  });

  it('readCategoryVocab: distinct categories of the last 500 rows, most used first, in their most used spelling', async () => {
    const r = (category: string) => ({ values: [n(46346), s('x'), s(category), s('m'), n(1)] });
    const { sheets, calls } = adapter([
      { path: /!A:A\?/, body: { values: Array.from({ length: 700 }, () => ['x']) } },
      gridRoute(200, [
        r('Restaurants'),
        r('restaurants'),
        r('Groceries'),
        r('Restaurants'),
        r(''),
        r('Travel'),
        r('Groceries'),
        r('Groceries'),
      ]),
    ]);
    expect(await sheets.readCategoryVocab('spending')).toEqual(['Groceries', 'Restaurants', 'Travel']);
    expect(calls[1]?.url.searchParams.get('ranges')).toBe("'Spending'!A201:F700");
  });

  describe('readGroceryStores (issue #43)', () => {
    /** `title: null`: TAB_GROCERY_STORES_TITLE unset. */
    const stores = (routes: FakeRoute[], title: string | null = 'grocery stores tracked') => {
      const fake = fakeGoogle(routes);
      const client = createSheetsClient(key, { fetchImplementation: fake.fetch, retries: 0 });
      const groceryStoresTitle = title ?? undefined;
      const sheets = new SheetsAdapter({
        client,
        spreadsheetId: 'SHEET',
        titles,
        mfaOwesHeaders: OWES,
        groceryStoresTitle,
      });
      return { sheets, ...fake };
    };
    const column = (values: unknown[]): FakeRoute => ({
      path: /\/values\//,
      body: { majorDimension: 'COLUMNS', values: [values] },
    });

    it('reads column A as displayed, one request, below an exact "Store Name" header', async () => {
      const { sheets, calls } = stores([column(['Store Name', 'corner grocer', ' market ', '', 'corner grocer'])]);
      expect(await sheets.readGroceryStores()).toEqual({ ok: true, stores: ['corner grocer', 'market'] });
      expect(calls).toHaveLength(1);
      expect(target(calls[0])).toBe("/v4/spreadsheets/SHEET/values/'grocery stores tracked'!A1:A1001");
      expect(calls[0]?.url.searchParams.get('valueRenderOption')).toBe('FORMATTED_VALUE');
      expect(calls[0]?.url.searchParams.get('majorDimension')).toBe('COLUMNS');
      expect(calls[0]?.method).toBe('GET');
    });

    it('an empty list is fine; a header other than exactly "Store Name" is header_mismatch', async () => {
      expect(await stores([column(['Store Name'])]).sheets.readGroceryStores()).toEqual({ ok: true, stores: [] });
      for (const values of [['store name', 'x'], ['Store Name ', 'x'], []]) {
        expect(await stores([column(values)]).sheets.readGroceryStores()).toEqual({
          ok: false,
          reason: 'header_mismatch',
        });
      }
    });

    it('makes no request when the tab is not configured', async () => {
      const { sheets, calls } = stores([], null);
      expect(await sheets.readGroceryStores()).toEqual({ ok: false, reason: 'not_configured' });
      expect(calls).toHaveLength(0);
    });

    it('a missing tab throws a value-free error, without the title', async () => {
      const { sheets } = stores([
        { path: /\/values\//, status: 400, body: apiError(400, 'INVALID_ARGUMENT', 'Unable to parse range: grocery') },
      ]);
      const err: unknown = await sheets.readGroceryStores().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect((err as Error).message).toBe('sheets readGroceryStores failed: HTTP 400 INVALID_ARGUMENT');
      expect(JSON.stringify(err)).not.toContain('grocery');
    });
  });

  describe('readDropdownLists', () => {
    const list = (...options: string[]) => ({
      columnType: 'DROPDOWN',
      dataValidationRule: { condition: { type: 'ONE_OF_LIST', values: options.map((o) => ({ userEnteredValue: o })) } },
    });
    // The API omits 0-valued fields (columnIndex 0, startRowIndex 0, startColumnIndex 0).
    const table = (over: Record<string, unknown> = {}) => ({
      range: { endRowIndex: 900, endColumnIndex: 8 },
      columnProperties: [
        { columnType: 'DATE' },
        { columnIndex: 1, columnType: 'TEXT' },
        { columnIndex: 2, ...list('Groceries', 'Restaurants', '', 'Groceries', 'Travel') },
        { columnIndex: 3, ...list('Card A', 'Venmo') },
      ],
      ...over,
    });
    const tablesRoute = (tables: unknown[]): FakeRoute => ({
      path: /\/spreadsheets\/SHEET\?/,
      body: { sheets: [{ tables }] },
    });

    it("reads C and D's options in the sheet's order, without blanks or repeats, in one request for the tab", async () => {
      const { sheets, calls } = adapter([tablesRoute([table()])]);
      expect(await sheets.readDropdownLists('partner_spending')).toEqual({
        category: { ok: true, options: ['Groceries', 'Restaurants', 'Travel'] },
        method: { ok: true, options: ['Card A', 'Venmo'] },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url.searchParams.get('ranges')).toBe("'Partner''s Tab'!A1");
      expect(calls[0]?.url.searchParams.get('fields')).toBe(
        'sheets(tables(range,columnProperties(columnIndex,columnType,dataValidationRule)))',
      );
    });

    it('finds the columns by their sheet position when the Table starts further right', async () => {
      const shifted = table({
        range: { startColumnIndex: 2, endColumnIndex: 4 },
        columnProperties: [list('Groceries'), { columnIndex: 1, ...list('Cash') }],
      });
      const { sheets } = adapter([tablesRoute([shifted])]);
      expect(await sheets.readDropdownLists('spending')).toEqual({
        category: { ok: true, options: ['Groceries'] },
        method: { ok: true, options: ['Cash'] },
      });
    });

    it.each([
      ['no Table', [], 'no_table'],
      ['a Table below row 1', [table({ range: { startRowIndex: 5, endColumnIndex: 8 } })], 'no_table'],
      ['a Table that ends before C', [table({ range: { endColumnIndex: 2 } })], 'no_table'],
      ['two Tables over row 1', [table(), table()], 'several_tables'],
    ])('falls back on %s (%s)', async (_label, tables, reason) => {
      const { sheets } = adapter([tablesRoute(tables)]);
      expect(await sheets.readDropdownLists('spending')).toEqual({
        category: { ok: false, reason },
        method: { ok: false, reason },
      });
    });

    it('gives a reason per column: not a dropdown, another rule type, an empty list', async () => {
      const odd = table({
        columnProperties: [
          { columnIndex: 2, columnType: 'TEXT' },
          {
            columnIndex: 3,
            columnType: 'DROPDOWN',
            dataValidationRule: { condition: { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: '=Lists!A:A' }] } },
          },
        ],
      });
      const { sheets } = adapter([tablesRoute([odd])]);
      expect(await sheets.readDropdownLists('spending')).toEqual({
        category: { ok: false, reason: 'not_dropdown' },
        method: { ok: false, reason: 'rule_type' },
      });

      const empty = table({
        columnProperties: [
          { columnIndex: 2, ...list(' ') },
          { columnIndex: 3, ...list() },
        ],
      });
      const second = adapter([tablesRoute([empty])]);
      expect(await second.sheets.readDropdownLists('spending')).toEqual({
        category: { ok: false, reason: 'empty_list' },
        method: { ok: false, reason: 'empty_list' },
      });
    });

    it('a failed request throws a value-free GoogleApiError naming the tab by key', async () => {
      const { sheets } = adapter([
        {
          path: /\/spreadsheets\/SHEET\?/,
          status: 403,
          body: apiError(403, 'PERMISSION_DENIED', "no 'Partner''s Tab'"),
        },
      ]);
      const err: unknown = await sheets.readDropdownLists('partner_spending').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect((err as Error).message).toBe(
        'sheets readDropdownLists(partner_spending) failed: HTTP 403 PERMISSION_DENIED',
      );
      expect(JSON.stringify(err)).not.toContain('Partner');
    });
  });

  it('errors name the tab by key, never by title, and drop Google’s message', async () => {
    const { sheets } = adapter([
      {
        path: /\/values\//,
        status: 400,
        body: apiError(400, 'INVALID_ARGUMENT', "Unable to parse range: 'Partner''s Tab'!A1:F1"),
      },
    ]);
    const err: unknown = await sheets.readHeader('partner_spending').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ tabKey: 'partner_spending', status: 400, reason: 'INVALID_ARGUMENT' });
    expect((err as Error).message).toBe('sheets readHeader(partner_spending) failed: HTTP 400 INVALID_ARGUMENT');
    expect(JSON.stringify(err)).not.toContain('Partner');
    expect((err as Error).cause).toBeUndefined();
  });

  it('keeps Google’s structured cause (ErrorInfo.reason), but not its metadata', async () => {
    const body = apiError(403, 'PERMISSION_DENIED', 'Google Sheets API has not been used in project Sentinel');
    const details = [
      { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ url: 'https://example.test/Sentinel' }] },
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'SERVICE_DISABLED',
        domain: 'googleapis.com',
        metadata: { consumer: 'projects/Sentinel' },
      },
    ];
    const { sheets } = adapter([{ path: /\/values\//, status: 403, body: { error: { ...body.error, details } } }]);
    const err: unknown = await sheets.readHeader('spending').catch((e: unknown) => e);
    expect(err).toMatchObject({ detail: 'SERVICE_DISABLED' });
    expect((err as Error).message).toBe(
      'sheets readHeader(spending) failed: HTTP 403 PERMISSION_DENIED [SERVICE_DISABLED]',
    );
    expect(JSON.stringify(err)).not.toContain('Sentinel');
  });

  it('drops a structured cause that is not a code', async () => {
    const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'free text Sentinel' }];
    const body = { error: { ...apiError(403, 'PERMISSION_DENIED', 'x').error, details } };
    const { sheets } = adapter([{ path: /\/values\//, status: 403, body }]);
    const err: unknown = await sheets.readHeader('spending').catch((e: unknown) => e);
    expect(err).toMatchObject({ detail: undefined });
    expect((err as Error).message).not.toContain('Sentinel');
  });
});
