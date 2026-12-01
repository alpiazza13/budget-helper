/**
 * The calcio tab's Location list for the editor (Stage 5c): the column isn't a dropdown in the sheet, so the app
 * offers the venues of the past year (`recentLocations`, most recently used first) and lets the user type a new one.
 * Cached in Meta `vocab#calcio` for 6 h like the spending tabs' lists (`tab-lists.ts`); a failed read uses the stale
 * cache, or an empty list. Never throws.
 */
import type { VocabCache } from '@budget-helper/contracts';
import { localDateOf, recentLocations } from '@budget-helper/domain';
import type { SheetPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import type { Clock, MetaRepo } from './ports/persistence.js';
import { VOCAB_TTL_MS } from './tab-lists.js';

/** How many of the calcio tab's last rows are read (the owner logs about 75 a year). */
export const CALCIO_LOCATION_SCAN_ROWS = 200;

export interface CalcioLocationsDeps {
  meta: Pick<MetaRepo, 'getVocab' | 'putVocab'>;
  sheets: Pick<SheetPort, 'readRows' | 'findNextEmptyRow'>;
  clock: Clock;
  logger: Logger;
}

export async function loadCalcioLocations(
  deps: CalcioLocationsDeps,
  opts: { logPrefix: string; describe: (e: unknown) => string },
): Promise<readonly string[]> {
  const { meta, sheets, clock, logger } = deps;
  const cached = await meta.getVocab('calcio').catch(() => undefined);
  if (cached?.locations && clock.now().getTime() - Date.parse(cached.fetchedAt) < VOCAB_TTL_MS) return cached.locations;
  let locations: string[];
  try {
    const next = await sheets.findNextEmptyRow('calcio');
    const toRow = next - 1;
    const fromRow = Math.max(2, next - CALCIO_LOCATION_SCAN_ROWS);
    const rows = toRow >= fromRow ? await sheets.readRows('calcio', { fromRow, toRow }) : [];
    const valid = rows.flatMap((r) => (r.result.ok ? [r.result.row] : []));
    locations = recentLocations(valid, localDateOf(clock.now()));
  } catch (e) {
    logger.warn(`${opts.logPrefix}.calcio_locations.unavailable`, { error: opts.describe(e) });
    return cached?.locations ?? [];
  }
  const entry: VocabCache = {
    tabKey: 'calcio',
    categories: [],
    categorySource: 'recent_rows',
    locations,
    fetchedAt: clock.now().toISOString(),
  };
  await meta.putVocab(entry).catch((e: unknown) => {
    logger.warn(`${opts.logPrefix}.calcio_locations.cache_write_failed`, { error: opts.describe(e) });
  });
  return locations;
}
