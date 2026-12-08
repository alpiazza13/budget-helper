/**
 * The dev-sheet lock (ADR-0033): one session at a time writes to the dev spreadsheet (live tests, publishing through
 * the local app or API). Two writers could both pick the same "next empty row". It's an agreement between sessions,
 * not enforced by the app: the `/implement` skill takes it before such a step and releases it afterwards.
 * A file created with `wx` (fails if it exists), so taking it is atomic.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLock, type DevSheetLock } from './worktree.js';

const LOCK_FILE = 'dev-sheet.json';

export function readLock(dir: string): DevSheetLock | undefined {
  try {
    return parseLock(readFileSync(join(dir, LOCK_FILE), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export type TakeResult =
  { status: 'taken' | 'already_yours'; lock: DevSheetLock } | { status: 'held'; lock: DevSheetLock };

/** Take the lock for `who`, or report who holds it. An unreadable lock file counts as held by "unknown". */
export function takeLock(dir: string, who: Omit<DevSheetLock, 'takenAt'>, now: Date): TakeResult {
  mkdirSync(dir, { recursive: true });
  const lock: DevSheetLock = { ...who, takenAt: now.toISOString() };
  try {
    writeFileSync(join(dir, LOCK_FILE), `${JSON.stringify(lock)}\n`, { flag: 'wx' });
    return { status: 'taken', lock };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const held = readLock(dir) ?? { branch: 'unknown', worktree: 'unknown', takenAt: now.toISOString() };
  return held.worktree === who.worktree ? { status: 'already_yours', lock: held } : { status: 'held', lock: held };
}

export type ReleaseResult = 'released' | 'not_held' | 'held_by_other';

/** Release the lock if `worktree` holds it, or whoever holds it with `force`. */
export function releaseLock(dir: string, worktree: string, force: boolean): ReleaseResult {
  if (!existsSync(join(dir, LOCK_FILE))) return 'not_held';
  // An unreadable lock file counts as someone else's.
  if (readLock(dir)?.worktree !== worktree && !force) return 'held_by_other';
  unlinkSync(join(dir, LOCK_FILE));
  return 'released';
}
