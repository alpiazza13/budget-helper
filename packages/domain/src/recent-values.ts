import type { LocalDate } from '@budget-helper/contracts';
import { addDays } from './dates.js';

/** Distinct nonblank values in a date window, ordered by their most recent row (date, then row order). */
export function recentDistinctValues<Row>(
  rows: readonly Row[],
  today: LocalDate,
  days: number,
  dateOf: (row: Row) => LocalDate,
  valueOf: (row: Row) => string | undefined,
  keyOf: (value: string) => string = (value) => value,
): string[] {
  const from = addDays(today, -days);
  const recent = rows
    .flatMap((row, index) => {
      const date = dateOf(row);
      const value = valueOf(row)?.trim();
      return date >= from && date <= today && value ? [{ date, index, value }] : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.index - a.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { value } of recent) {
    const key = keyOf(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}
