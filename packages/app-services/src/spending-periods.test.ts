import type { SpendingTabKey } from '@budget-helper/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { T0, spendingRow } from './testing/builders.js';
import { CapturingLogger, FakeClock, FakeMeta, FakeSheetBook } from './testing/fakes.js';
import { loadSpendingPeriods, SPENDING_PERIODS_TTL_MS } from './spending-periods.js';

let clock: FakeClock;
let meta: FakeMeta;
let sheets: FakeSheetBook;
let logger: CapturingLogger;

beforeEach(() => {
  clock = new FakeClock(Date.parse(T0));
  meta = new FakeMeta();
  sheets = new FakeSheetBook();
  logger = new CapturingLogger();
});

const load = (tab: SpendingTabKey = 'spending') =>
  loadSpendingPeriods({ meta, sheets, clock, logger }, tab, {
    logPrefix: 'meta',
    describe: (error) => (error instanceof Error ? error.name : 'unknown'),
  });

describe('loadSpendingPeriods', () => {
  it('loads per-tab values and preserves the category cache timestamp', async () => {
    meta.vocab.set('spending', {
      tabKey: 'spending',
      categories: ['Food'],
      categorySource: 'dropdown',
      methods: ['Card A'],
      fetchedAt: '2026-11-20T19:00:00.000Z',
    });
    sheets.type('spending', 2, spendingRow({ date: '2025-11-20', period: 'At boundary' }));
    sheets.type('spending', 3, spendingRow({ date: '2026-11-19', period: 'November' }));
    sheets.type('spending', 4, spendingRow({ date: '2026-11-20', period: 'December' }));
    sheets.type('spending', 5, spendingRow({ date: '2026-11-20', period: 'November' }));
    sheets.type('partner_spending', 2, spendingRow({ period: 'Partner period' }));

    expect(await load()).toEqual(['November', 'December', 'At boundary']);
    expect(await load('partner_spending')).toEqual(['Partner period']);
    expect(meta.vocab.get('spending')).toMatchObject({
      categories: ['Food'],
      methods: ['Card A'],
      fetchedAt: '2026-11-20T19:00:00.000Z',
      periods: ['November', 'December', 'At boundary'],
      periodsFetchedAt: T0,
    });
  });

  it('reads at most the latest 500 rows', async () => {
    sheets.type('spending', 2, spendingRow({ period: 'Outside scan' }));
    sheets.type('spending', 503, spendingRow({ period: 'Within scan' }));

    expect(await load()).toEqual(['Within scan']);
  });

  it('refreshes the list after 15 minutes', async () => {
    sheets.type('spending', 2, spendingRow({ period: 'Old' }));
    expect(await load()).toEqual(['Old']);
    sheets.type('spending', 3, spendingRow({ period: 'New' }));

    clock.advance(SPENDING_PERIODS_TTL_MS - 1);
    expect(await load()).toEqual(['Old']);

    clock.advance(1);
    expect(await load()).toEqual(['New', 'Old']);
  });

  it('uses stale cached periods if reading rows fails', async () => {
    sheets.type('spending', 2, spendingRow({ period: 'November' }));
    const periods = await load();
    clock.advance(SPENDING_PERIODS_TTL_MS + 1);
    sheets.failReads = new Error('down');

    expect(await load()).toEqual(periods);
    expect(logger.lines.some((line) => line.event === 'meta.periods.unavailable')).toBe(true);
  });
});
