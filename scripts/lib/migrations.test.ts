import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepos, createTestTables, localDynamoAvailable, type TestTables } from '@budget-helper/adapters';
import type { Clock } from '@budget-helper/app-services';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MigrationLockLostError,
  MigrationLockedError,
  discoverMigrations,
  loadMigration,
  runMigrations,
  type Migration,
  type MigrationFile,
} from './migrations.js';

describe('discoverMigrations / loadMigration', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bh-mig-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('finds NNNN-name.ts files in order, ignoring other files and tests', async () => {
    for (const f of ['0002-b.ts', '0001-a-thing.ts', 'README.md', '0003-c.test.ts']) await writeFile(join(dir, f), '');
    expect((await discoverMigrations(dir)).map((f) => f.id)).toEqual(['0001-a-thing', '0002-b']);
  });

  it('returns nothing for a missing directory', async () => {
    expect(await discoverMigrations(join(dir, 'nope'))).toEqual([]);
  });

  it.each([['1-short.ts'], ['0001_Bad.ts'], ['0001-.ts'], ['0001--x.ts'], ['helper.ts']])(
    'rejects a misnamed %s',
    async (name) => {
      await writeFile(join(dir, name), '');
      await expect(discoverMigrations(dir)).rejects.toThrow(/NNNN-kebab-name/);
    },
  );

  it('rejects two migrations with the same number', async () => {
    await writeFile(join(dir, '0001-a.ts'), '');
    await writeFile(join(dir, '0001-b.ts'), '');
    await expect(discoverMigrations(dir)).rejects.toThrow(/share the number 0001/);
  });

  it('loads a migration module and checks its shape', async () => {
    await writeFile(join(dir, '0001-ok.ts'), "export default { description: 'ok', async up() {} };\n");
    await writeFile(join(dir, '0002-bad.ts'), 'export default { up: 1 };\n');
    const [ok, bad] = await discoverMigrations(dir);
    if (!ok || !bad) throw new Error('expected two files');
    expect((await loadMigration(ok)).description).toBe('ok');
    await expect(loadMigration(bad)).rejects.toThrow(/default export/);
  });
});

const available = await localDynamoAvailable();

describe.skipIf(!available)('runMigrations (DynamoDB Local)', () => {
  let t: TestTables | undefined;
  beforeAll(async () => {
    t = await createTestTables();
  }, 60_000);
  afterAll(async () => {
    await t?.drop();
  }, 60_000);

  const clock: Clock = { now: () => new Date('2026-11-22T10:00:00.000Z') };

  function setup(migrations: Record<string, Migration>) {
    if (!t) throw new Error('tables not created');
    const ctx = t.ctx;
    const repos = createRepos(ctx, clock);
    const files: MigrationFile[] = Object.keys(migrations).map((id) => ({ id, path: `/virtual/${id}.ts` }));
    const log: string[] = [];
    return {
      repos,
      log,
      run: (dryRun = false) =>
        runMigrations({
          files,
          load: (f) => Promise.resolve(migrations[f.id] as Migration),
          meta: repos.meta,
          lock: repos.lock,
          clock,
          context: { ctx, repos },
          log: (m) => log.push(m),
          dryRun,
        }),
    };
  }

  it('runs pending migrations in order, records them, and skips them next time', async () => {
    const ran: string[] = [];
    const mk = (id: string): Migration => ({
      description: id,
      up: ({ log }) => {
        ran.push(id);
        log('did it');
        return Promise.resolve();
      },
    });
    const s = setup({ '0001-a': mk('a'), '0002-b': mk('b') });

    expect((await s.run(true)).pending).toEqual(['0001-a', '0002-b']);
    expect(ran).toEqual([]);

    const first = await s.run();
    expect(first.applied).toEqual(['0001-a', '0002-b']);
    expect(ran).toEqual(['a', 'b']);
    expect(s.log).toEqual(['→ 0001-a: a', '  did it', '→ 0002-b: b', '  did it']);
    expect((await s.repos.meta.listMigrations()).map((m) => m.id)).toEqual(['0001-a', '0002-b']);

    const second = await s.run();
    expect(second.applied).toEqual([]);
    expect(ran).toEqual(['a', 'b']);
    // The lock was released.
    expect(await s.repos.lock.acquire('migrate', 1000)).toBeDefined();
    await s.repos.lock.forceRelease('migrate');
  });

  it('stops at the first failure without recording it, and reports unknown recorded ids', async () => {
    const ran: string[] = [];
    const s = setup({
      '0001-a': { description: 'a', up: () => Promise.resolve() },
      '0003-fails': { description: 'fails', up: () => Promise.reject(new Error('boom')) },
      '0004-after': {
        description: 'after',
        up: () => {
          ran.push('after');
          return Promise.resolve();
        },
      },
    });
    await expect(s.run()).rejects.toThrow('boom');
    expect(ran).toEqual([]);
    const ids = (await s.repos.meta.listMigrations()).map((m) => m.id);
    expect(ids).not.toContain('0003-fails');
    // 0002-b was recorded by the previous test and has no file in this set.
    expect((await s.run(true)).unknownRecorded).toEqual(['0002-b']);
  });

  it('stops without recording when the lock is lost mid-migration', async () => {
    const s = setup({
      '0010-long': {
        description: 'long',
        up: async ({ renewLock }) => {
          await renewLock(); // still ours: fine
          // Simulate expiry + another run taking over.
          await s.repos.lock.forceRelease('migrate');
          await s.repos.lock.acquire('migrate', 60_000);
          await renewLock();
        },
      },
    });
    await expect(s.run()).rejects.toBeInstanceOf(MigrationLockLostError);
    expect((await s.repos.meta.listMigrations()).map((m) => m.id)).not.toContain('0010-long');
    // The other run's lease is left alone.
    expect(await s.repos.lock.acquire('migrate', 1000)).toBeUndefined();
    await s.repos.lock.forceRelease('migrate');
  });

  it('refuses to run while another run holds the lock', async () => {
    const s = setup({});
    const held = await s.repos.lock.acquire('migrate', 60_000);
    await expect(s.run()).rejects.toBeInstanceOf(MigrationLockedError);
    if (held) await s.repos.lock.release(held);
  });
});
