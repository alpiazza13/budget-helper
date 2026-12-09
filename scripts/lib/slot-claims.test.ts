import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STALE_MS, claimSlot, releaseSlot } from './slot-claims.js';

const NOW = new Date('2026-12-07T10:00:00Z');
let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bh-slots-'));
  dir = join(root, 'bh-locks');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('slot claims', () => {
  it('gives each claimer its own slot, lowest first', () => {
    expect(claimSlot(dir, join(root, 'a'), NOW)).toBe(1);
    expect(claimSlot(dir, join(root, 'b'), NOW)).toBe(2);
    expect(releaseSlot(dir, 1, join(root, 'a'))).toBe(true);
    expect(claimSlot(dir, join(root, 'c'), NOW)).toBe(1);
  });

  it('skips slots existing worktrees use, even without a claim file', () => {
    expect(claimSlot(dir, join(root, 'a'), NOW, [1, 2])).toBe(3);
  });

  it('returns undefined when all 9 are claimed', () => {
    for (let i = 1; i <= 9; i++) {
      mkdirSync(join(root, `w${String(i)}`));
      expect(claimSlot(dir, join(root, `w${String(i)}`), NOW)).toBe(i);
    }
    expect(claimSlot(dir, join(root, 'x'), NOW)).toBeUndefined();
  });

  it('is released only by the path that claimed it', () => {
    claimSlot(dir, join(root, 'a'), NOW);
    expect(releaseSlot(dir, 1, join(root, 'b'))).toBe(false);
    expect(claimSlot(dir, join(root, 'b'), NOW)).toBe(2);
  });

  it('takes over a claim whose folder is gone only once it is stale', () => {
    claimSlot(dir, join(root, 'gone'), NOW); // folder never created
    expect(claimSlot(dir, join(root, 'b'), new Date(NOW.getTime() + 60_000))).toBe(2);
    expect(claimSlot(dir, join(root, 'c'), new Date(NOW.getTime() + STALE_MS + 1))).toBe(1);
  });

  it('never takes over a claim whose folder exists, or an unreadable claim', () => {
    mkdirSync(join(root, 'a'));
    claimSlot(dir, join(root, 'a'), NOW);
    writeFileSync(join(dir, 'slot-2.json'), 'garbage');
    const later = new Date(NOW.getTime() + 10 * STALE_MS);
    expect(claimSlot(dir, join(root, 'b'), later)).toBe(3);
  });
});
