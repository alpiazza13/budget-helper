import {
  GoogleApiError,
  SYNC_LOCK,
  SyncFloodError,
  WrongMailboxError,
  type Lease,
  type LockPort,
  type MetaRepo,
  type SyncSummary,
} from '@budget-helper/app-services';
import type { SyncCursor } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { explainSyncError, formatSummary, parseInitArgs, runSyncInit } from './sync-cli.js';

function memory(initial?: SyncCursor) {
  let cursor = initial;
  const held = new Set<string>();
  const meta = {
    getSyncCursor: () => Promise.resolve(cursor),
    putSyncCursor: (c: SyncCursor) => {
      cursor = c;
      return Promise.resolve();
    },
  } as unknown as MetaRepo;
  const lock: LockPort = {
    acquire: (name) => {
      if (held.has(name)) return Promise.resolve(undefined);
      held.add(name);
      return Promise.resolve({ name, owner: 'o', expiresAt: 0 });
    },
    renew: (lease: Lease) => Promise.resolve(lease),
    release: (lease) => Promise.resolve(held.delete(lease.name)),
    forceRelease: (name) => Promise.resolve(held.delete(name)),
  };
  return { meta, lock, held, cursor: () => cursor };
}

const now = () => new Date('2026-11-23T15:00:00.000Z');
const mail = { currentHistoryId: () => Promise.resolve('4242') };

describe('parseInitArgs', () => {
  it('takes exactly one of --from-now / --since', () => {
    expect(parseInitArgs({ 'from-now': true })).toEqual({ mode: 'from-now' });
    expect(parseInitArgs({ since: '2026-11-01' })).toEqual({ mode: 'since', date: '2026-11-01' });
    expect(parseInitArgs({})).toMatch(/Usage/);
    expect(parseInitArgs({ 'from-now': true, since: '2026-11-01' })).toMatch(/Usage/);
    expect(parseInitArgs({ since: '11/1/2026' })).toMatch(/date like/);
  });
});

describe('runSyncInit', () => {
  it('--from-now stores the current history ID and "now"', async () => {
    const m = memory();
    const out = await runSyncInit({ mode: 'from-now' }, false, { ...m, mail, now });
    expect(out.code).toBe(0);
    expect(m.cursor()).toEqual({ historyId: '4242', startFrom: '2026-11-23T15:00:00.000Z' });
    expect(m.held.has(SYNC_LOCK)).toBe(false);
  });

  it('--since stores midnight of that day in New York, with no history cursor', async () => {
    const m = memory();
    await runSyncInit({ mode: 'since', date: '2026-11-01' }, false, { ...m, mail, now });
    expect(m.cursor()).toEqual({ startFrom: '2026-11-01T04:00:00.000Z' });
  });

  it('refuses to replace a cursor without --force, a future date, or while a sync runs', async () => {
    const existing = memory({ historyId: '1', lastSuccessAt: '2026-11-22T10:00:00.000Z' });
    const refused = await runSyncInit({ mode: 'from-now' }, false, { ...existing, mail, now });
    expect(refused.code).toBe(1);
    expect(refused.lines[0]).toMatch(/already exists/);
    expect((await runSyncInit({ mode: 'from-now' }, true, { ...existing, mail, now })).code).toBe(0);

    const future = await runSyncInit({ mode: 'since', date: '2026-11-24' }, false, { ...memory(), mail, now });
    expect(future.lines[0]).toMatch(/future/);

    const running = memory();
    await running.lock.acquire(SYNC_LOCK, 1);
    expect((await runSyncInit({ mode: 'from-now' }, false, { ...running, mail, now })).lines[0]).toMatch(/running/);
  });

  it('checks for an existing cursor only while holding the lock, and releases it after refusing', async () => {
    const m = memory({ historyId: '1' });
    const seenWithLock: boolean[] = [];
    const getSyncCursor = m.meta.getSyncCursor.bind(m.meta);
    m.meta.getSyncCursor = () => {
      seenWithLock.push(m.held.has(SYNC_LOCK));
      return getSyncCursor();
    };
    const out = await runSyncInit({ mode: 'from-now' }, false, { ...m, mail, now });
    expect(out.lines[0]).toMatch(/already exists/);
    expect(seenWithLock).toEqual([true]);
    expect(m.held.has(SYNC_LOCK)).toBe(false);
  });
});

const summary = (over: Partial<SyncSummary> = {}): SyncSummary => ({
  outcome: 'completed',
  usedFallback: false,
  listed: 3,
  alreadyStored: 0,
  skipped: 0,
  stored: 2,
  suggested: 2,
  ignored: 0,
  unparsed: 0,
  unreadable: 0,
  suggestionsCreated: 1,
  linked: 1,
  resolved: 0,
  wouldResolve: 0,
  processingErrors: 0,
  notStored: 0,
  gaveUp: [],
  cursorAdvanced: true,
  duplicateCheckSkipped: [],
  aiFailures: 0,
  aiCalls: 0,
  aiCallsSkipped: 0,
  fallbackSuggestions: 0,
  securitySkipped: 0,
  ...over,
});

describe('formatSummary', () => {
  it('reports counts and whether the cursor advanced', () => {
    expect(formatSummary(summary()).join('\n')).toMatch(/suggestions created 1, Venmo copies linked 1[\s\S]*advanced/);
    expect(formatSummary(summary({ cursorAdvanced: false, notStored: 2 })).at(-1)).toMatch(/NOT advanced: 2/);
    expect(formatSummary(summary({ outcome: 'not_initialized' }))[0]).toMatch(/sync:init/);
    const text = formatSummary(summary({ gaveUp: ['abc123'], unreadable: 1 })).join('\n');
    expect(text).toMatch(/gave up on abc123 after repeated failures/);
    expect(text).toMatch(/1 given-up message\(s\) listed under Needs attention → Couldn't be read/);
    // Given up on, but a record of it already existed (no placeholder written): no "listed" line.
    expect(formatSummary(summary({ gaveUp: ['abc123'] })).join('\n')).not.toMatch(/Couldn't be read/);
  });

  it('reports the AI fallback, skipped security mail and AI failures only when there are any', () => {
    const quiet = formatSummary(summary()).join('\n');
    expect(quiet).not.toMatch(/AI|security/);
    const busy = formatSummary(summary({ fallbackSuggestions: 2, securitySkipped: 1, aiFailures: 3 })).join('\n');
    expect(busy).toMatch(/2 from the AI fallback/);
    expect(busy).toMatch(/1 account-security email\(s\) kept from the AI/);
    expect(busy).toMatch(/3 AI call\(s\) failed/);
    expect(formatSummary(summary({ aiCalls: 100, aiCallsSkipped: 7, aiLimit: 'run' })).join('\n')).toMatch(
      /per-run AI call limit reached after 100 call\(s\) this run: 7 email\(s\)/,
    );
    expect(formatSummary(summary({ aiCalls: 3, aiCallsSkipped: 1, aiLimit: 'day' })).join('\n')).toMatch(
      /daily AI call limit reached after 3 call\(s\)/,
    );
  });
});

describe('explainSyncError', () => {
  it('points to the fix, without values', () => {
    expect(explainSyncError(new GoogleApiError('gmail', 'history.list', 400, 'invalid_grant'))).toMatch(
      /gmail:authorize/,
    );
    expect(explainSyncError(new WrongMailboxError())).toMatch(/RUNBOOK/);
    expect(explainSyncError(new Error('secret content'))).toBe('sync failed: Error');
    expect(explainSyncError(new SyncFloodError(4213, 500))).toMatch(
      /^Flood breaker: 4213 messages listed, more than 500 of them new \(the flood limit\); nothing was processed\..*delete it \(Trash\).*--allow-flood/,
    );
  });
});
