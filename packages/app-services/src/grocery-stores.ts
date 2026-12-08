/**
 * The "Grocery stores tracked" list (issue #43): the Period options of a `groceries` row, read from the sheet's tab
 * (`TAB_GROCERY_STORES_TITLE`, one column `Store Name`). Cached in Meta `grocery-stores` for 15 minutes (owner
 * decision D4), so a store added to the tab reaches sync at once after that and the editor within about 25 minutes
 * (its own 10-minute copy of `GET /meta/tabs` on top). A failed read uses the stale cache, or nothing. Never throws,
 * except sync's run-stopping errors. `undefined` means unknown (not configured, wrong header, or unreadable with
 * nothing cached): the editor then shows a plain text box and sync can't call a store untracked.
 */
import type { GroceryStoresCache } from '@budget-helper/contracts';
import type { SheetPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import type { Clock, MetaRepo } from './ports/persistence.js';

/** The list (Meta `grocery-stores`) is re-read from the sheet when older than this. */
export const GROCERY_STORES_TTL_MS = 15 * 60_000;

export interface GroceryStoresDeps {
  meta: Pick<MetaRepo, 'getGroceryStores' | 'putGroceryStores'>;
  sheets: Pick<SheetPort, 'readGroceryStores'>;
  clock: Clock;
  logger: Logger;
}

export async function loadGroceryStores(
  deps: GroceryStoresDeps,
  opts: { logPrefix: string; isFatal?: (e: unknown) => boolean; describe: (e: unknown) => string },
): Promise<readonly string[] | undefined> {
  const { meta, sheets, clock, logger } = deps;
  const cached = await meta.getGroceryStores().catch((e: unknown) => {
    if (opts.isFatal?.(e) === true) throw e;
    return undefined;
  });
  if (cached && clock.now().getTime() - Date.parse(cached.fetchedAt) < GROCERY_STORES_TTL_MS) return cached.stores;
  let read;
  try {
    read = await sheets.readGroceryStores();
  } catch (e) {
    if (opts.isFatal?.(e) === true) throw e;
    logger.warn(`${opts.logPrefix}.grocery_stores.unavailable`, {
      error: opts.describe(e),
      stale: cached !== undefined,
    });
    return cached?.stores;
  }
  if (!read.ok) {
    // Not configured is the feature switched off: nothing to report. A wrong header is the owner's to fix.
    if (read.reason !== 'not_configured') {
      logger.warn(`${opts.logPrefix}.grocery_stores.unavailable`, { reason: read.reason });
    }
    return undefined;
  }
  const entry: GroceryStoresCache = { stores: read.stores, fetchedAt: clock.now().toISOString() };
  await meta.putGroceryStores(entry).catch((e: unknown) => {
    if (opts.isFatal?.(e) === true) throw e;
    logger.warn(`${opts.logPrefix}.grocery_stores.cache_write_failed`, { error: opts.describe(e) });
  });
  return read.stores;
}
