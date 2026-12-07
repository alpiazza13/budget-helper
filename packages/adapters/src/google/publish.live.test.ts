/**
 * Live publish test (`pnpm test:live`, LIVE_TESTS=1): Stage 6b's "Done when" against the DEV spreadsheet only
 * (CLAUDE.md rule 3). PublishService runs over the real SheetsAdapter, pointed at a throwaway tab `bh-live-<ulid>`
 * (created here with the spending headers, deleted afterwards); suggestions, locks and the mailbox are in-memory
 * fakes, so nothing is stored and nothing is trashed. The real tabs are never touched.
 *
 * A "crash" is a write that lands while its response is lost: the adapter's write runs, then the wrapper throws.
 * Assertions compare synthetic values and counts only.
 */
import { PublishService, testing, type SheetPort } from '@budget-helper/app-services';
import type { SpendingRow, Suggestion } from '@budget-helper/contracts';
import { TABS } from '@budget-helper/domain';
import type { sheets_v4 } from '@googleapis/sheets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSheetsConfig } from '../config.js';
import { newId } from '../ids.js';
import { callGoogle } from './errors.js';
import { REPO_ROOT, liveEnv } from './live-env.js';
import { loadServiceAccountKey } from './service-account.js';
import { a1, createSheetsClient, SheetsAdapter } from './sheets-adapter.js';

let client: sheets_v4.Sheets;
let spreadsheetId: string;
const scratch = `bh-live-${newId()}`;
let scratchSheetId: number | undefined;

const adapter = () =>
  new SheetsAdapter({
    client,
    spreadsheetId,
    // Only the spending tab is written here; every key points at the throwaway tab.
    titles: { spending: scratch, partner_spending: scratch, calcio: scratch, mfa_money: scratch },
    mfaOwesHeaders: testing.TEST_MFA_OWES_HEADERS,
  });

/** The adapter, except that the next row/cell write lands and then "crashes" (its response is lost). */
function crashingAfterWrite(): SheetPort {
  const real = adapter();
  let crashed = false;
  const crashOnce = () => {
    if (crashed) return;
    crashed = true;
    throw new Error('simulated crash after the write landed');
  };
  return Object.assign(Object.create(real) as SheetPort, {
    writeRow: async (...args: Parameters<SheetPort['writeRow']>) => {
      await real.writeRow(...args);
      crashOnce();
    },
    writeCell: async (...args: Parameters<SheetPort['writeCell']>) => {
      await real.writeCell(...args);
      crashOnce();
    },
  });
}

async function batchUpdate(operation: string, requests: sheets_v4.Schema$Request[]) {
  return callGoogle('sheets', `live.${operation}`, () =>
    client.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }),
  );
}

beforeAll(async () => {
  const config = loadSheetsConfig(liveEnv());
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
  const added = await batchUpdate('addSheet', [{ addSheet: { properties: { title: scratch } } }]);
  scratchSheetId = added.data.replies?.[0]?.addSheet?.properties?.sheetId ?? undefined;
  await callGoogle('sheets', 'live.put', () =>
    client.spreadsheets.values.update({
      spreadsheetId,
      range: a1(scratch, 'A1:F1'),
      valueInputOption: 'RAW',
      requestBody: { values: [[...TABS.spending.headers]] },
    }),
  );
}, 60_000);

afterAll(async () => {
  if (scratchSheetId === undefined) return;
  await batchUpdate('deleteSheet', [{ deleteSheet: { sheetId: scratchSheetId } }]);
}, 60_000);

function harness(sheets: SheetPort, store = testing) {
  const clock = new store.FakeClock(Date.parse(store.T0));
  const suggestions = new store.FakeSuggestions();
  const deps = {
    suggestions,
    emails: new store.FakeEmails(),
    interactions: new store.FakeInteractions(),
    memory: new store.FakeMemory(),
    mail: new store.FakeMail(),
    lock: new store.FakeLock(clock),
    clock,
    logger: new store.CapturingLogger(),
    newId: store.testIds('01JQVE'),
  };
  return { deps, suggestions, service: (s: SheetPort = sheets) => new PublishService({ ...deps, sheets: s }) };
}

const row: SpendingRow = {
  date: '2026-11-20',
  description: 'bh-live publish',
  category: 'Test',
  method: 'Test Card',
  priceCents: 7289,
};

describe('PublishService, live (dev spreadsheet, throwaway tab)', () => {
  it('approve after a crash mid-publish: the row is in the sheet exactly once', async () => {
    const h = harness(crashingAfterWrite());
    const s: Suggestion = testing.suggestion(1, { operations: [{ type: 'append', tabKey: 'spending', row }] });
    await h.suggestions.create(s);

    const failed = await h.service().approve(s.id, 0, testing.USER);
    expect(failed.status).toBe('publish_failed');
    expect(failed.opStatus[0]).toMatchObject({ state: 'writing', rowNumber: 2 });

    // Retry with a fresh adapter, as a new request would.
    const out = await h.service(adapter()).retry(s.id, failed.version, testing.USER);
    expect(out.status).toBe('published');
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 2 });

    const sheets = adapter();
    expect(await sheets.findNextEmptyRow('spending')).toBe(3);
    expect(await sheets.readRows('spending', { fromRow: 2, toRow: 2 })).toEqual([
      { rowNumber: 2, result: { ok: true, row } },
    ]);
  });

  // Adjusts the row the previous test published (row 2, $72.89): run the file as a whole, not this test alone.
  it('a reimbursement adjust after a crash: the price is reduced exactly once', async () => {
    const h = harness(crashingAfterWrite());
    const rowRef = { rowNumber: 2, expected: { date: row.date, description: row.description, priceCents: 7289 } };
    const s: Suggestion = testing.suggestion(2, {
      kind: 'reimbursement',
      parsedEvent: undefined,
      operations: [{ type: 'adjust', tabKey: 'spending', rowRef, deltaCents: -3645 }],
    });
    await h.suggestions.create(s);

    const failed = await h.service().approve(s.id, 0, testing.USER);
    expect(failed.opStatus[0]).toMatchObject({ state: 'writing', rowNumber: 2 });
    const out = await h.service(adapter()).retry(s.id, failed.version, testing.USER);
    expect(out.status).toBe('published');

    const [read] = await adapter().readRows('spending', { fromRow: 2, toRow: 2 });
    expect(read).toEqual({ rowNumber: 2, result: { ok: true, row: { ...row, priceCents: 3644 } } });
  });
});
