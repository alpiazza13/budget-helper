import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLock, releaseLock, takeLock } from './devsheet-lock.js';

const A = { branch: 'feature-a', worktree: '.claude/worktrees/feature-a' };
const B = { branch: 'fix-b', worktree: '.claude/worktrees/fix-b' };
const NOW = new Date('2026-12-07T10:00:00Z');

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'bh-lock-')), 'bh-locks'); // created on first take
});
afterEach(() => {
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

describe('dev-sheet lock', () => {
  it('is taken once; a second worktree is told who holds it', () => {
    expect(takeLock(dir, A, NOW).status).toBe('taken');
    expect(takeLock(dir, A, NOW).status).toBe('already_yours');
    const r = takeLock(dir, B, NOW);
    expect(r.status).toBe('held');
    expect(r.lock.branch).toBe('feature-a');
  });

  it('is released only by its holder, unless forced', () => {
    takeLock(dir, A, NOW);
    expect(releaseLock(dir, B.worktree, false)).toBe('held_by_other');
    expect(readLock(dir)?.branch).toBe('feature-a');
    expect(releaseLock(dir, B.worktree, true)).toBe('released');
    expect(readLock(dir)).toBeUndefined();
    expect(takeLock(dir, B, NOW).status).toBe('taken');
    expect(releaseLock(dir, B.worktree, false)).toBe('released');
    expect(releaseLock(dir, B.worktree, false)).toBe('not_held');
  });

  it('treats an unreadable lock file as held by someone else', () => {
    takeLock(dir, A, NOW);
    writeFileSync(join(dir, 'dev-sheet.json'), 'garbage');
    expect(takeLock(dir, B, NOW).status).toBe('held');
    expect(releaseLock(dir, B.worktree, false)).toBe('held_by_other');
    expect(releaseLock(dir, B.worktree, true)).toBe('released');
  });
});
