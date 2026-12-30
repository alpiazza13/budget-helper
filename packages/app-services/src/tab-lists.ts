/**
 * A spending tab's Category and Method lists (IMPLEMENTATION_PLAN "Fixes and enhancements before Stage 8", item 2):
 * the options of the columns' Table dropdowns, so the editor's strict pick, the AI's lists and `new_category` match
 * exactly what the sheet accepts. Each column falls back on its own, never failing: Category to the distinct values of
 * the recent rows, Method to `CARD_ROUTES` + `Venmo`. Cached in Meta `vocab#<tab>` for 6 h. Used by SyncService (the
 * AI context and `new_category`), ReviewService (`GET /meta/tabs`) and `pnpm eval`.
 */
import type { CategorySource, SpendingTabKey, VocabCache } from '@budget-helper/contracts';
import { VENMO_METHOD, type CardRoutes } from '@budget-helper/domain';
import type { DropdownList, SheetPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import type { Clock, MetaRepo } from './ports/persistence.js';

/** A tab's lists (Meta `vocab#<tab>`) are re-read from the sheet when older than this. */
export const VOCAB_TTL_MS = 6 * 60 * 60_000;

export type MethodSource = 'dropdown' | 'card_routes';

export interface TabLists {
  /** `undefined`: unknown (the sheet couldn't be read and nothing is cached), so `new_category` isn't checked. */
  categories: readonly string[] | undefined;
  methods: readonly string[];
}

export interface FreshTabLists {
  categories: readonly string[];
  categorySource: CategorySource;
  methods: readonly string[];
  methodSource: MethodSource;
}

export type TabListsSheets = Pick<SheetPort, 'readDropdownLists' | 'readCategoryVocab'>;

export interface TabListsDeps {
  meta: Pick<MetaRepo, 'getVocab' | 'putVocab'>;
  sheets: TabListsSheets;
  clock: Clock;
  logger: Logger;
}

export interface TabListsOptions {
  /** `CARD_ROUTES`, for the Method fallback. */
  cardRoutes: CardRoutes;
  /** Log event prefix: `sync` or `meta`. */
  logPrefix: string;
  /** Errors that must propagate instead of falling back (sync's run-stopping errors). */
  isFatal?: (e: unknown) => boolean;
  /** Describes an error for logs, value-free. */
  describe: (e: unknown) => string;
}

/** `CARD_ROUTES` methods for the tab, then `Venmo` (the Method fallback, and the list before item 2). */
export function routeMethods(cardRoutes: CardRoutes, tab: SpendingTabKey): string[] {
  const fromRoutes = Object.values(cardRoutes)
    .filter((r) => r.tab === tab)
    .map((r) => r.method);
  return [...new Set([...fromRoutes, VENMO_METHOD])];
}

/**
 * Read both lists from the sheet now, with no cache: the dropdowns, and the recent rows only if the Category column
 * has none. `onFallback` hears each column that fell back and why (a value-free code).
 * @throws whatever the reads throw (a failed `readDropdownLists`, or `readCategoryVocab` when it is needed)
 */
export async function readTabLists(
  sheets: TabListsSheets,
  tab: SpendingTabKey,
  cardRoutes: CardRoutes,
  onFallback: (column: 'category' | 'method', reason: string) => void = () => undefined,
): Promise<FreshTabLists> {
  const lists = await sheets.readDropdownLists(tab);
  const category = await fromDropdownOr(
    lists.category,
    () => sheets.readCategoryVocab(tab),
    (r) => {
      onFallback('category', r);
    },
  );
  const method = await fromDropdownOr(
    lists.method,
    () => Promise.resolve(routeMethods(cardRoutes, tab)),
    (r) => {
      onFallback('method', r);
    },
  );
  return {
    categories: category.values,
    categorySource: category.fromDropdown ? 'dropdown' : 'recent_rows',
    methods: method.values,
    methodSource: method.fromDropdown ? 'dropdown' : 'card_routes',
  };
}

async function fromDropdownOr(
  list: DropdownList,
  fallback: () => Promise<string[]>,
  onFallback: (reason: string) => void,
): Promise<{ values: string[]; fromDropdown: boolean }> {
  if (list.ok) return { values: list.options, fromDropdown: true };
  onFallback(list.reason);
  return { values: await fallback(), fromDropdown: false };
}

/**
 * The tab's lists: the Meta cache if younger than VOCAB_TTL_MS, else read from the sheet and cached. If the sheet
 * read fails, the stale cache is used; with no cache, Category falls back to the recent rows if they can be read
 * (else nothing) and Method to the route methods. Nothing is cached then, so the next call tries the dropdowns again.
 * A fresh Method dropdown that lacks a routed method (exact spelling) is logged as `tab_lists.routes_missing`
 * (counts only): those suggestions would need their Method re-picked before approving.
 */
export async function loadTabLists(deps: TabListsDeps, tab: SpendingTabKey, opts: TabListsOptions): Promise<TabLists> {
  const { meta, sheets, clock, logger } = deps;
  const cached = await meta.getVocab(tab).catch(() => undefined);
  const fromCache = (c: VocabCache): TabLists => ({
    categories: c.categories,
    methods: c.methods ?? routeMethods(opts.cardRoutes, tab),
  });
  if (cached && clock.now().getTime() - Date.parse(cached.fetchedAt) < VOCAB_TTL_MS) return fromCache(cached);
  let fresh: FreshTabLists;
  try {
    fresh = await readTabLists(sheets, tab, opts.cardRoutes, (column, reason) => {
      logger.info(`${opts.logPrefix}.tab_lists.fallback`, { tabKey: tab, column, reason });
    });
  } catch (e) {
    if (opts.isFatal?.(e)) throw e;
    logger.warn(`${opts.logPrefix}.tab_lists.unavailable`, { tabKey: tab, error: opts.describe(e) });
    if (cached) return fromCache(cached);
    return { categories: await recentRowsOrNothing(deps, tab, opts), methods: routeMethods(opts.cardRoutes, tab) };
  }
  if (fresh.methodSource === 'dropdown') {
    const routed = routeMethods(opts.cardRoutes, tab);
    const missing = routed.filter((m) => !fresh.methods.includes(m)).length;
    if (missing > 0)
      logger.warn(`${opts.logPrefix}.tab_lists.routes_missing`, { tabKey: tab, missing, of: routed.length });
  }
  const entry: VocabCache = {
    tabKey: tab,
    categories: [...fresh.categories],
    categorySource: fresh.categorySource,
    ...(fresh.methodSource === 'dropdown' ? { methods: [...fresh.methods] } : {}),
    ...(cached?.periods === undefined ? {} : { periods: cached.periods }),
    ...(cached?.periodsFetchedAt === undefined ? {} : { periodsFetchedAt: cached.periodsFetchedAt }),
    fetchedAt: clock.now().toISOString(),
  };
  await meta.putVocab(entry).catch((e: unknown) => {
    logger.warn(`${opts.logPrefix}.tab_lists.cache_write_failed`, { tabKey: tab, error: opts.describe(e) });
  });
  return { categories: fresh.categories, methods: fresh.methods };
}

/** The recent rows' categories when the dropdown read failed and nothing is cached; `undefined` if that fails too. */
async function recentRowsOrNothing(
  { sheets, logger }: TabListsDeps,
  tab: SpendingTabKey,
  opts: TabListsOptions,
): Promise<readonly string[] | undefined> {
  try {
    return await sheets.readCategoryVocab(tab);
  } catch (e) {
    if (opts.isFatal?.(e)) throw e;
    logger.warn(`${opts.logPrefix}.tab_lists.unavailable`, { tabKey: tab, error: opts.describe(e) });
    return undefined;
  }
}
