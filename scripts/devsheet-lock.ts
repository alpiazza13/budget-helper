/**
 * `pnpm devsheet:lock take|release|status [--force]` (ADR-0033, LOCAL_DEV "Parallel sessions").
 *
 * The agreement that one session at a time writes to the dev spreadsheet. `take` exits 1 and names the holder when
 * another worktree has it; `release --force` clears a lock left by a session that has ended.
 */
import { execFileSync } from 'node:child_process';
import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { readLock, releaseLock, takeLock } from './lib/devsheet-lock.js';
import { REPO_ROOT, devSheetLockDir, mainRepoRoot } from './lib/env-file.js';
import { describeLock } from './lib/worktree.js';

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({ args: rest, options: { force: { type: 'boolean', default: false } } });

const dir = devSheetLockDir();
const worktree = relative(mainRepoRoot(), REPO_ROOT) || '.';
const branch = execFileSync('git', ['-C', REPO_ROOT, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
const now = new Date();

switch (command) {
  case 'take': {
    const r = takeLock(dir, { branch: branch || '(detached)', worktree }, now);
    if (r.status === 'held') {
      console.error(`The dev sheet is locked by ${describeLock(r.lock, now)}. Wait for it, or ask the owner.`);
      process.exitCode = 1;
    } else {
      console.log(
        r.status === 'taken' ? 'Took the dev-sheet lock.' : 'This worktree already holds the dev-sheet lock.',
      );
    }
    break;
  }
  case 'release': {
    const r = releaseLock(dir, worktree, values.force);
    if (r === 'held_by_other') {
      const held = readLock(dir);
      console.error(
        `The dev-sheet lock is held by ${held ? describeLock(held, now) : 'an unreadable lock file'}. ` +
          'Use --force only if that session has ended.',
      );
      process.exitCode = 1;
    } else {
      console.log(r === 'released' ? 'Released the dev-sheet lock.' : 'The dev-sheet lock was not held.');
    }
    break;
  }
  case 'status': {
    const held = readLock(dir);
    console.log(held ? `Dev sheet locked by ${describeLock(held, now)}.` : 'The dev sheet is free.');
    break;
  }
  default:
    console.error('Usage: pnpm devsheet:lock take | release [--force] | status');
    process.exitCode = 1;
}
