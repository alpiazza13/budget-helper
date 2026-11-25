// Integration tests against DynamoDB Local (see testing.ts for skip/required behavior).
import { SYNC_LOCK, publishLockName, sheetLockName } from '@budget-helper/app-services';
import { TabKey } from '@budget-helper/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoLeaseLock, LockName } from './lease-lock.js';
import { createTestTables, localDynamoAvailable, type TestTables } from './testing.js';

const available = await localDynamoAvailable();

/** A clock the test moves by hand. */
function manualClock(start = Date.parse('2026-11-22T10:00:00.000Z')) {
  let now = start;
  return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
}

describe.skipIf(!available)('DynamoLeaseLock (DynamoDB Local)', () => {
  let t: TestTables | undefined;

  beforeAll(async () => {
    t = await createTestTables();
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  }, 60_000);

  const lockWith = (clock: { now(): Date }) => {
    if (!t) throw new Error('tables not created');
    return new DynamoLeaseLock(t.ctx, clock);
  };

  it('lets one holder at a time take a lease, and others take it once it expires', async () => {
    const clock = manualClock();
    const a = lockWith(clock);
    const b = lockWith(clock);

    const lease = await a.acquire('sync', 5000);
    expect(lease).toBeDefined();
    expect(await b.acquire('sync', 5000)).toBeUndefined();
    // Other names are independent.
    expect(await b.acquire('sheet:spending', 5000)).toBeDefined();

    clock.advance(4999);
    expect(await b.acquire('sync', 5000)).toBeUndefined();
    clock.advance(1);
    const taken = await b.acquire('sync', 5000);
    expect(taken).toBeDefined();

    // The first holder lost it: renew and release do nothing.
    if (!lease) throw new Error('unreachable');
    expect(await a.renew(lease, 5000)).toBeUndefined();
    expect(await a.release(lease)).toBe(false);
    expect(await a.acquire('sync', 5000)).toBeUndefined();
  });

  it('only one of many concurrent acquirers wins', async () => {
    const clock = manualClock();
    const locks = Array.from({ length: 8 }, () => lockWith(clock));
    const leases = await Promise.all(locks.map((l) => l.acquire('race', 10_000)));
    expect(leases.filter(Boolean)).toHaveLength(1);
  });

  it('renews and releases its own lease', async () => {
    const clock = manualClock();
    const lock = lockWith(clock);
    const lease = await lock.acquire('renew', 1000);
    if (!lease) throw new Error('expected a lease');
    clock.advance(900);
    const renewed = await lock.renew(lease, 1000);
    expect(renewed?.expiresAt).toBe(lease.expiresAt + 900);
    clock.advance(900);
    expect(await lock.acquire('renew', 1000)).toBeUndefined();
    expect(await lock.release(lease)).toBe(true);
    expect(await lock.acquire('renew', 1000)).toBeDefined();
  });

  it('force-releases whoever holds it', async () => {
    const lock = lockWith(manualClock());
    await lock.acquire('stuck', 60_000);
    expect(await lock.forceRelease('stuck')).toBe(true);
    expect(await lock.forceRelease('stuck')).toBe(false);
    expect(await lock.acquire('stuck', 60_000)).toBeDefined();
  });

  it('rejects bad names and TTLs', async () => {
    const lock = lockWith(manualClock());
    await expect(lock.acquire('Bad Name', 1000)).rejects.toThrow();
    await expect(lock.acquire('ok', 0)).rejects.toThrow(RangeError);
  });

  it('accepts every lock name the services build (a publish lock names an uppercase ULID)', async () => {
    const names = [SYNC_LOCK, publishLockName('01M88CB3C0W7DYY1RMXHGPFZHT'), ...TabKey.options.map(sheetLockName)];
    for (const name of names) expect({ name, valid: LockName.safeParse(name).success }).toEqual({ name, valid: true });
    const lease = await lockWith(manualClock()).acquire(publishLockName('01M88CB3C0W7DYY1RMXHGPFZHT'), 1000);
    expect(lease).toBeDefined();
  });
});
