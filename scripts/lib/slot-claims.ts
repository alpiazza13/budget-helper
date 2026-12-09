/**
 * Slot claims (ADR-0033): `worktree:new` claims a slot with a file created atomically (`wx`) in the shared
 * `.git/bh-locks/` folder *before* the slow `git worktree add`, so two sessions starting at once never get the same
 * slot. `worktree:remove` deletes the claim. A claim whose worktree folder doesn't exist and is older than
 * `STALE_MS` (a `worktree:new` that crashed, or a worktree removed by hand) is taken over. Two sessions taking over
 * the same stale claim in the same instant could still both win; that needs a crash leftover plus a simultaneous
 * start, and is accepted.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_SLOT } from './worktree.js';

export const STALE_MS = 10 * 60_000;

interface Claim {
  path: string;
  claimedAt: string;
}

const claimFile = (dir: string, slot: number) => join(dir, `slot-${String(slot)}.json`);

function readClaim(dir: string, slot: number): Claim | undefined {
  try {
    const v = JSON.parse(readFileSync(claimFile(dir, slot), 'utf8')) as Partial<Claim>;
    return typeof v.path === 'string' && typeof v.claimedAt === 'string'
      ? { path: v.path, claimedAt: v.claimedAt }
      : undefined;
  } catch {
    return undefined;
  }
}

function isStale(claim: Claim | undefined, now: Date): boolean {
  // An unreadable claim is never taken over automatically (fails closed).
  if (!claim) return false;
  return !existsSync(claim.path) && now.getTime() - Date.parse(claim.claimedAt) > STALE_MS;
}

/**
 * Claim the lowest free slot for `path`, or undefined when all are claimed. `taken` are the slots existing worktrees
 * use (their `.worktree-slot`), skipped even without a claim file (e.g. `.git/bh-locks` was cleared).
 */
export function claimSlot(dir: string, path: string, now: Date, taken: readonly number[] = []): number | undefined {
  mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify({ path, claimedAt: now.toISOString() } satisfies Claim)}\n`;
  for (let slot = 1; slot <= MAX_SLOT; slot++) {
    if (taken.includes(slot)) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(claimFile(dir, slot), body, { flag: 'wx' });
        return slot;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      if (attempt > 0 || !isStale(readClaim(dir, slot), now)) break;
      unlinkSync(claimFile(dir, slot));
    }
  }
  return undefined;
}

/** Release `slot` if `path` claimed it. */
export function releaseSlot(dir: string, slot: number, path: string): boolean {
  if (readClaim(dir, slot)?.path !== path) return false;
  unlinkSync(claimFile(dir, slot));
  return true;
}
