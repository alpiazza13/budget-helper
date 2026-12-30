/**
 * Spending tabs' Period options for the editor (issue #74): distinct values from the past year, most recently used
 * first. Reads at most the last 500 rows per tab and caches the list in that tab's Meta `vocab#<tab>` item for 15 min.
 * A failed read uses the stale cache or an empty list. Never writes to Sheets or throws for an unavailable list.
 */
import type { SpendingTabKey, VocabCache } from '@budget-helper/contracts';
import { localDateOf, recentPeriods } from '@budget-helper/domain';
import type { SheetPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import type { Clock, MetaRepo } from './ports/persistence.js';
import { VOCAB_TTL_MS } from './tab-lists.js';

export const SPENDING_PERIOD_SCAN_ROWS = 500;
export const SPENDING_PERIODS_TTL_MS = 15 * 60_000;

export interface SpendingPeriodsDeps {
  meta: Pick<MetaRepo, 'getVocab' | 'putVocab'>;
  sheets: Pick<SheetPort, 'readRows' | 'findNextEmptyRow'>;
  clock: Clock;
  logger: Logger;
}

export async function loadSpendingPeriods(
  deps: SpendingPeriodsDeps,
  tab: SpendingTabKey,
  opts: { logPrefix: string; describe: (e: unknown) => string },
): Promise<readonly string[]> {
  const { meta, sheets, clock, logger } = deps;
  const cached = await meta.getVocab(tab).catch(() => undefined);
  if (
    cached?.periods !== undefined &&
    cached.periodsFetchedAt !== undefined &&
    clock.now().getTime() - Date.parse(cached.periodsFetchedAt) < SPENDING_PERIODS_TTL_MS
  )
    return cached.periods;

  let periods: string[];
  try {
    const next = await sheets.findNextEmptyRow(tab);
    const toRow = next - 1;
    const fromRow = Math.max(2, next - SPENDING_PERIOD_SCAN_ROWS);
    const rows = toRow >= fromRow ? await sheets.readRows(tab, { fromRow, toRow }) : [];
    const valid = rows.flatMap((r) => (r.result.ok ? [r.result.row] : []));
    periods = recentPeriods(valid, localDateOf(clock.now()));
  } catch (e) {
    logger.warn(`${opts.logPrefix}.periods.unavailable`, { tabKey: tab, error: opts.describe(e) });
    return cached?.periods ?? [];
  }

  const now = clock.now();
  const entry: VocabCache = {
    tabKey: tab,
    categories: cached?.categories ?? [],
    categorySource: cached?.categorySource ?? 'recent_rows',
    ...(cached?.methods === undefined ? {} : { methods: cached.methods }),
    periods,
    periodsFetchedAt: now.toISOString(),
    fetchedAt: cached?.fetchedAt ?? new Date(now.getTime() - VOCAB_TTL_MS).toISOString(),
  };
  await meta.putVocab(entry).catch((e: unknown) => {
    logger.warn(`${opts.logPrefix}.periods.cache_write_failed`, { tabKey: tab, error: opts.describe(e) });
  });
  return periods;
}
