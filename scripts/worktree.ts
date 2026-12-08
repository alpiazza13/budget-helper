/**
 * Parallel sessions (ADR-0033, LOCAL_DEV "Parallel sessions"). Run from the main folder.
 *
 *   pnpm worktree:new <branch>                     a worktree on a new branch from origin/main, with its own slot
 *   pnpm worktree:new <branch> --real-ai           … keeping the main SUGGESTER (default: fake)
 *   pnpm worktree:env <branch> [--real-ai]         regenerate a worktree's .env from the main one, in place
 *   pnpm worktree:list                             worktrees, their branches and slots
 *   pnpm worktree:remove <branch> [--drop-tables]  remove the worktree (and, with the flag, its slot's tables)
 *
 * `new` creates `.claude/worktrees/<branch>` and in it: the slot file, a generated `.env` (own TABLE_PREFIX and
 * API_PORT, GMAIL_RESOLVE_ACTION=none, SUGGESTER=fake unless --real-ai; lib/worktree.ts), a link to `secrets/`
 * (and `.claude/settings.local.json` if present), `pnpm install`, private gitleaks rules, the slot's tables with
 * the migrations recorded, and a copy of the Users allowlist (users only: no email or suggestion data). Prints
 * table prefixes, ports and counts; never values or addresses.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createDynamoClient,
  createPersistence,
  deleteTables,
  dynamoOptions,
  type DataConfig,
} from '@budget-helper/adapters';
import { loadDataEnvOrExit, requireLocalEndpointOrExit } from './lib/data-env.js';
import { readLock, releaseLock } from './lib/devsheet-lock.js';
import { REPO_ROOT, mainRepoRoot, readEnvFile, sharedLocksDir } from './lib/env-file.js';
import { claimSlot, releaseSlot } from './lib/slot-claims.js';
import {
  SLOT_FILE,
  WORKTREES_DIR,
  WorktreeEnvError,
  isValidBranchName,
  parseSlot,
  slotPorts,
  slotTablePrefix,
  worktreeEnvText,
} from './lib/worktree.js';

const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  options: { 'drop-tables': { type: 'boolean', default: false }, 'real-ai': { type: 'boolean', default: false } },
  allowPositionals: true,
});

const MAIN = mainRepoRoot();

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function git(args: string[], cwd = MAIN): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function run(cmd: string, args: string[], cwd: string): void {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

interface Worktree {
  path: string;
  branch: string | undefined;
  slot: number | undefined;
}

function worktrees(): Worktree[] {
  const out: Worktree[] = [];
  for (const block of git(['worktree', 'list', '--porcelain']).split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    const slotFile = join(path, SLOT_FILE);
    const slot = existsSync(slotFile) ? parseSlot(readFileSync(slotFile, 'utf8')) : undefined;
    out.push({ path, branch, slot });
  }
  return out;
}

function requireMainFolder(): void {
  if (resolve(REPO_ROOT) !== resolve(MAIN)) fail(`Run this from the main folder (${MAIN}), not from a worktree.`);
}

async function createNew(branch: string | undefined): Promise<void> {
  requireMainFolder();
  if (!branch || !isValidBranchName(branch)) {
    fail('Usage: pnpm worktree:new <branch>, named stage-<n>-<name>, feature-<name> or fix-<name> (CLAUDE.md).');
  }
  const path = join(MAIN, WORKTREES_DIR, branch);
  if (existsSync(path)) fail(`${relative(MAIN, path)} already exists.`);
  run('git', ['fetch', '--quiet', 'origin', 'main'], MAIN);
  if (git(['branch', '--list', branch]) !== '') fail(`A local branch ${branch} already exists.`);
  if (git(['ls-remote', '--heads', 'origin', branch]) !== '') fail(`origin already has a branch ${branch}.`);

  const mainEnvPath = join(MAIN, '.env');
  const mainEnv = readEnvFile(mainEnvPath);
  if (!mainEnv) fail('The main folder has no .env (docs/SETUP.md).');

  // Claimed atomically before the slow `git worktree add`, so two sessions starting at once get different slots.
  const locks = sharedLocksDir();
  const taken = worktrees().flatMap((w) => (w.slot === undefined ? [] : [w.slot]));
  const slot = claimSlot(locks, path, new Date(), taken);
  if (slot === undefined) fail('All 9 slots are in use: remove a finished worktree first (pnpm worktree:list).');
  let envText: string;
  try {
    envText = worktreeEnvText(readFileSync(mainEnvPath, 'utf8'), mainEnv, slot, { realAi: values['real-ai'] });
    // --no-track: a branch started from origin/main would otherwise track main, and `git pull` there would pull it.
    run('git', ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, 'origin/main'], MAIN);
  } catch (e) {
    releaseSlot(locks, slot, path);
    if (e instanceof WorktreeEnvError) fail(`Can't make the worktree's .env: ${e.message}.`);
    throw e;
  }
  writeFileSync(join(path, SLOT_FILE), `${String(slot)}\n`);
  writeFileSync(join(path, '.env'), envText, { mode: 0o600 });
  for (const linked of ['secrets', '.claude/settings.local.json']) {
    if (existsSync(join(MAIN, linked))) symlinkSync(join(MAIN, linked), join(path, linked));
  }

  run('pnpm', ['install', '--frozen-lockfile', '--silent'], path);
  run('pnpm', ['-s', 'secrets:gitleaks'], path);
  run('pnpm', ['-s', 'db:create-tables'], path);
  // Fresh tables have no migration records: record them now (each migration is a no-op on empty tables), so a later
  // branch's `pnpm migrate` here runs only its own new migration (as for `.env.prod-local`, LOCAL_DEV).
  run('pnpm', ['-s', 'migrate'], path);
  const copied = await copyAllowlist(path);

  const ports = slotPorts(slot);
  console.log('');
  console.log(`Worktree ${relative(MAIN, path)} on ${branch} (from origin/main), slot ${String(slot)}:`);
  console.log(`  tables  ${loadDataEnvOrExit(join(path, '.env')).TABLE_PREFIX}* (${String(copied)} user(s) copied)`);
  console.log(`  API     :${String(ports.api)} (pnpm dev:api); web app on :5173, one worktree at a time`);
  console.log(`  e2e     API :${String(ports.e2eApi)}, web :${String(ports.e2eWeb)}`);
  console.log('  Gmail   GMAIL_RESOLVE_ACTION=none');
  console.log(
    values['real-ai']
      ? "  AI      as in the main .env (--real-ai): this slot's daily AI limit is counted separately"
      : `  AI      SUGGESTER=fake (pnpm worktree:env ${branch} --real-ai to use the real AI)`,
  );
}

/**
 * Regenerate a slot worktree's `.env` from the main `.env` in place: picks up a changed main `.env`, or switches the
 * real AI on (`--real-ai`) or back off, for a branch already in progress. Same slot, tables and ports.
 */
function regenerateEnv(branch: string | undefined): void {
  requireMainFolder();
  if (!branch || !isValidBranchName(branch)) fail('Usage: pnpm worktree:env <branch> [--real-ai]');
  const path = join(MAIN, WORKTREES_DIR, branch);
  const slot = worktrees().find((w) => resolve(w.path) === resolve(path))?.slot;
  if (slot === undefined) fail(`No slot worktree at ${relative(MAIN, path)} (made by pnpm worktree:new).`);
  const mainEnvPath = join(MAIN, '.env');
  const mainEnv = readEnvFile(mainEnvPath);
  if (!mainEnv) fail('The main folder has no .env (docs/SETUP.md).');
  try {
    const text = worktreeEnvText(readFileSync(mainEnvPath, 'utf8'), mainEnv, slot, { realAi: values['real-ai'] });
    writeFileSync(join(path, '.env'), text, { mode: 0o600 });
  } catch (e) {
    if (e instanceof WorktreeEnvError) fail(`Can't make the worktree's .env: ${e.message}.`);
    throw e;
  }
  run('pnpm', ['-s', 'secrets:gitleaks'], path);
  console.log(
    `Regenerated ${relative(MAIN, path)}/.env (slot ${String(slot)}, ` +
      `${values['real-ai'] ? 'AI as in the main .env' : 'SUGGESTER=fake'}). Restart its pnpm dev if running.`,
  );
}

/** Copy the Users table (the sign-in allowlist) from the main folder's tables. Users only; prints a count. */
async function copyAllowlist(path: string): Promise<number> {
  const from = createPersistence(loadDataEnvOrExit(join(MAIN, '.env')));
  const to = createPersistence(loadDataEnvOrExit(join(path, '.env')));
  try {
    const users = await from.users.list();
    for (const u of users) await to.users.put(u);
    return users.length;
  } finally {
    from.client.destroy();
    to.client.destroy();
  }
}

function list(): void {
  for (const w of worktrees()) {
    const where = resolve(w.path) === resolve(MAIN) ? '. (main folder)' : relative(MAIN, w.path);
    const slot = w.slot === undefined ? (where.startsWith('.') ? 'slot 0' : 'no slot') : `slot ${String(w.slot)}`;
    console.log(`${where}  ${w.branch ?? '(detached)'}  ${slot}`);
  }
}

async function remove(branch: string | undefined): Promise<void> {
  requireMainFolder();
  if (!branch || !isValidBranchName(branch)) fail('Usage: pnpm worktree:remove <branch> [--drop-tables]');
  const path = join(MAIN, WORKTREES_DIR, branch);
  const target = worktrees().find((w) => resolve(w.path) === resolve(path));
  if (!target) fail(`No worktree at ${relative(MAIN, path)}.`);
  const slot = target.slot;

  // Read its config before the folder (and its .env) is gone. Tables are dropped only when they are provably this
  // slot's own: a worktree made another way could name the main folder's tables.
  let config: DataConfig | undefined;
  if (values['drop-tables']) {
    const mainPrefix = loadDataEnvOrExit(join(MAIN, '.env')).TABLE_PREFIX;
    config = loadDataEnvOrExit(join(path, '.env'));
    requireLocalEndpointOrExit(config, 'worktree:remove --drop-tables');
    if (slot === undefined || config.TABLE_PREFIX !== slotTablePrefix(mainPrefix, slot)) {
      fail(
        `Nothing removed: ${relative(MAIN, path)}'s tables aren't its slot's own (no ${SLOT_FILE}, or another ` +
          'TABLE_PREFIX). Remove it without --drop-tables.',
      );
    }
  }
  // Git refuses (and changes nothing) if the worktree has uncommitted changes or untracked files.
  try {
    run('git', ['worktree', 'remove', path], MAIN);
  } catch {
    fail(`Nothing removed: ${relative(MAIN, path)} has uncommitted or untracked files (git status there).`);
  }
  console.log(`Removed ${relative(MAIN, path)}.`);
  const lockDir = sharedLocksDir();
  if (slot !== undefined) releaseSlot(lockDir, slot, path);
  if (readLock(lockDir)?.worktree === relative(MAIN, path)) {
    releaseLock(lockDir, relative(MAIN, path), false);
    console.log('Released the dev-sheet lock it held.');
  }
  try {
    git(['branch', '-d', branch]);
    console.log(`Deleted the local branch ${branch}.`);
  } catch {
    console.log(`Kept the local branch ${branch}: it isn't merged into the main folder's branch (pull main first?).`);
  }
  if (config) {
    const client = createDynamoClient(dynamoOptions(config));
    try {
      for (const r of await deleteTables(client, config.TABLE_PREFIX)) console.log(`  ${r.name}: ${r.status}`);
    } finally {
      client.destroy();
    }
  } else {
    console.log('Its tables were kept (add --drop-tables to delete them).');
  }
}

switch (command) {
  case 'new':
    await createNew(positionals[0]);
    break;
  case 'list':
    list();
    break;
  case 'env':
    regenerateEnv(positionals[0]);
    break;
  case 'remove':
    await remove(positionals[0]);
    break;
  default:
    fail(
      'Usage: pnpm worktree:new <branch> [--real-ai] | worktree:env <branch> [--real-ai] | worktree:list | ' +
        'worktree:remove <branch> [--drop-tables]',
    );
}
