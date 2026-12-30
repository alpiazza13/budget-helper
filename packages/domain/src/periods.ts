import type { LocalDate, SheetSpendingRow } from '@budget-helper/contracts';
import { recentDistinctValues } from './recent-values.js';

/** The editor's spending Period list covers rows dated within this many days. */
export const PERIOD_LIST_DAYS = 365;

/**
 * Distinct, nonblank Period values from rows in the past year, most recently used first. Matching is exact after trim;
 * when a value appears more than once, its most recent row determines its position.
 */
export function recentPeriods(rows: readonly SheetSpendingRow[], today: LocalDate): string[] {
  return recentDistinctValues(
    rows,
    today,
    PERIOD_LIST_DAYS,
    (row) => row.date,
    (row) => row.period,
  );
}
