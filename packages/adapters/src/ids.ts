import type { Clock } from '@budget-helper/app-services';
import { monotonicFactory } from 'ulid';

const next = monotonicFactory();

/** A new ULID (CLAUDE.md: IDs are ULIDs). Monotonic within this process, so IDs made in one millisecond still sort. */
export function newId(at?: number): string {
  return next(at);
}

export const systemClock: Clock = { now: () => new Date() };
