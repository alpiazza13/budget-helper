/**
 * Data migrations (ADR-0015). A migration is `scripts/migrations/NNNN-kebab-name.ts` whose default export is
 * `{ description, up(context) }`. `pnpm migrate` runs, in id order, every migration not yet recorded as
 * `migration#<id>` in Meta, recording each one right after it succeeds, and stops at the first failure.
 *
 * Migrations must be idempotent: a crash between `up()` finishing and the record being written re-runs it.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MigrationId } from '@budget-helper/contracts';
import type { Clock, Lease, LockPort, MetaRepo } from '@budget-helper/app-services';
import type { DynamoContext, Repos } from '@budget-helper/adapters';

export interface MigrationContext {
  /** Raw document client + table names, for scans and bulk rewrites. */
  ctx: DynamoContext;
  repos: Repos;
  /** Progress output. Never log item contents (CLAUDE.md rule 8): counts and ids only. */
  log: (message: string) => void;
  /**
   * Extend `lock#migrate` by another MIGRATE_LOCK_TTL_MS. A migration that may run longer than that (e.g. a big scan)
   * calls it every few minutes. Throws if the lock was lost, so the migration stops instead of overlapping a new run.
   */
  renewLock: () => Promise<void>;
}

export interface Migration {
  description: string;
  up(context: MigrationContext): Promise<void>;
}

export interface MigrationFile {
  id: string;
  path: string;
}

/**
 * Migration files in `dir`, sorted by id. A file's id is its name without `.ts` and must pass the same `MigrationId`
 * rule as the stored record, so every file can be recorded. Rejects misnamed `.ts` files and duplicate numbers.
 */
export async function discoverMigrations(dir: string): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const files: MigrationFile[] = [];
  const numbers = new Map<string, string>();
  for (const name of names.sort()) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
    const id = name.slice(0, -'.ts'.length);
    if (!MigrationId.safeParse(id).success) {
      throw new Error(`${name}: migration files must be named NNNN-kebab-name.ts`);
    }
    const number = id.slice(0, 4);
    const other = numbers.get(number);
    if (other) throw new Error(`${name} and ${other} share the number ${number}`);
    numbers.set(number, name);
    files.push({ id, path: join(dir, name) });
  }
  return files;
}

export async function loadMigration(file: MigrationFile): Promise<Migration> {
  const mod = (await import(pathToFileURL(file.path).href)) as { default?: Partial<Migration> };
  const m = mod.default;
  if (typeof m?.description !== 'string' || typeof m.up !== 'function') {
    throw new Error(`${file.id}: default export must be { description: string, up(context) }`);
  }
  return m as Migration;
}

export interface RunOptions {
  files: MigrationFile[];
  load: (file: MigrationFile) => Promise<Migration>;
  meta: Pick<MetaRepo, 'listMigrations' | 'recordMigration'>;
  lock: LockPort;
  clock: Clock;
  context: Omit<MigrationContext, 'log' | 'renewLock'>;
  log: (message: string) => void;
  dryRun?: boolean;
}

export interface RunResult {
  applied: string[];
  pending: string[];
  /** Recorded in Meta but with no file: probably a branch mismatch. Reported, not fatal. */
  unknownRecorded: string[];
}

/** A migration can run for a while (bulk rewrites); the lease is renewed before each one. */
export const MIGRATE_LOCK_TTL_MS = 15 * 60 * 1000;

export class MigrationLockedError extends Error {
  override readonly name = 'MigrationLockedError';
  constructor() {
    super('another `pnpm migrate` is running (lock#migrate is held); retry later or `pnpm meta:unlock migrate`');
  }
}

export class MigrationLockLostError extends Error {
  override readonly name = 'MigrationLockLostError';
  constructor() {
    super('lost lock#migrate (expired and taken by another run); stopping');
  }
}

export async function runMigrations(opts: RunOptions): Promise<RunResult> {
  const acquired = await opts.lock.acquire('migrate', MIGRATE_LOCK_TTL_MS);
  if (!acquired) throw new MigrationLockedError();
  // Held in an object: renewLock (also called from inside migrations) clears it when the lease is lost.
  const held: { lease: Lease | undefined } = { lease: acquired };
  const renewLock = async () => {
    held.lease = held.lease && (await opts.lock.renew(held.lease, MIGRATE_LOCK_TTL_MS));
    if (!held.lease) throw new MigrationLockLostError();
  };
  try {
    const recorded = new Set((await opts.meta.listMigrations()).map((m) => m.id));
    const fileIds = new Set(opts.files.map((f) => f.id));
    const pendingFiles = opts.files.filter((f) => !recorded.has(f.id));
    const result: RunResult = {
      applied: [],
      pending: pendingFiles.map((f) => f.id),
      unknownRecorded: [...recorded].filter((id) => !fileIds.has(id)).sort(),
    };
    if (opts.dryRun) return result;

    for (const file of pendingFiles) {
      await renewLock();
      const migration = await opts.load(file);
      opts.log(`→ ${file.id}: ${migration.description}`);
      await migration.up({
        ...opts.context,
        log: (m) => {
          opts.log(`  ${m}`);
        },
        renewLock,
      });
      // Don't record a migration whose run may have overlapped another.
      await renewLock();
      await opts.meta.recordMigration({ id: file.id, appliedAt: opts.clock.now().toISOString() });
      result.applied.push(file.id);
    }
    result.pending = result.pending.filter((id) => !result.applied.includes(id));
    return result;
  } finally {
    if (held.lease) await opts.lock.release(held.lease);
  }
}
