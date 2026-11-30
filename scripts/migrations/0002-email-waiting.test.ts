import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  createRepos,
  createTestTables,
  EMAILS_SCHEMA_VERSION,
  localDynamoAvailable,
  type Repos,
  type TestTables,
} from '@budget-helper/adapters';
import type { SourceEmail } from '@budget-helper/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import migration, { backfillWaiting, needsWaiting } from './0002-email-waiting.js';

let n = 0;
function makeEmail(overrides: Partial<SourceEmail> = {}): SourceEmail {
  n++;
  return {
    messageId: `m${n}`,
    threadId: 't1',
    from: 'Alerts <alerts@example.com>',
    subject: 'Your receipt',
    internalDate: 1_763_650_800_000 + n,
    disposition: 'unparsed',
    suggestionIds: [],
    version: 0,
    ingestedAt: '2026-11-20T15:00:00.000Z',
    ...overrides,
  };
}
const dismissedAt = '2026-11-22T10:00:00.000Z';

describe('needsWaiting', () => {
  it('is true only for an unparsed/ignored email, not dismissed, without waiting', () => {
    expect(needsWaiting({ disposition: 'unparsed' })).toBe(true);
    expect(needsWaiting({ disposition: 'ignored' })).toBe(true);
    expect(needsWaiting({ disposition: 'ignored', dismissedAt })).toBe(false);
    expect(needsWaiting({ disposition: 'ignored', waiting: 'ignored' })).toBe(false);
    expect(needsWaiting({ disposition: 'suggested' })).toBe(false);
  });
});

const available = await localDynamoAvailable();

describe.skipIf(!available)('0002-email-waiting (DynamoDB Local)', () => {
  let t: TestTables | undefined;
  let repos: Repos;
  beforeAll(async () => {
    t = await createTestTables();
    repos = createRepos(t.ctx);
  }, 60_000);
  afterAll(async () => {
    await t?.drop();
  }, 60_000);

  const ctx = () => {
    if (!t) throw new Error('tables not created');
    return t.ctx;
  };
  /** As written by the code before item 3: no `waiting` attribute. */
  const putOld = (e: SourceEmail) =>
    ctx().doc.send(new PutCommand({ TableName: ctx().tables.emails, Item: { ...e, schemaVersion: 2 } }));
  const raw = async (messageId: string) =>
    (await ctx().doc.send(new GetCommand({ TableName: ctx().tables.emails, Key: { messageId } }))).Item;
  const waitingIds = async (d: 'unparsed' | 'ignored') =>
    (await repos.emails.listByDisposition(d, {}, { dismissed: false })).items.map((e) => e.messageId);

  it('backfills waiting emails across scan pages, skips the rest, and is idempotent', async () => {
    const unparsed = makeEmail({ disposition: 'unparsed' });
    const ignored = makeEmail({ disposition: 'ignored', resolved: { at: dismissedAt, action: 'label' } });
    const dismissed = makeEmail({ disposition: 'ignored', dismissedAt, version: 3 });
    const suggested = makeEmail({ disposition: 'suggested' });
    for (const e of [unparsed, ignored, dismissed, suggested]) await putOld(e);
    expect(EMAILS_SCHEMA_VERSION).toBe(2);
    expect(await waitingIds('unparsed')).toEqual([]);

    const logs: string[] = [];
    await backfillWaiting({ ctx: ctx(), repos, log: (m) => logs.push(m), renewLock: () => Promise.resolve() }, 1);
    expect(logs).toEqual([
      'SourceEmails: scanned 4, backfilled 2, skipped (dismissed meanwhile) 0, skipped (changed meanwhile) 0, ' +
        'skipped (gone) 0',
    ]);
    expect(await waitingIds('unparsed')).toEqual([unparsed.messageId]);
    expect(await waitingIds('ignored')).toEqual([ignored.messageId]);
    // The record itself is unchanged apart from its version.
    expect(await repos.emails.get(ignored.messageId)).toEqual({ ...ignored, version: 1 });
    expect((await raw(dismissed.messageId))?.waiting).toBeUndefined();
    expect((await raw(dismissed.messageId))?.version).toBe(3);
    expect((await raw(suggested.messageId))?.waiting).toBeUndefined();

    // A re-run (e.g. after a crash before the record was written) changes nothing.
    logs.length = 0;
    await migration.up({ ctx: ctx(), repos, log: (m) => logs.push(m), renewLock: () => Promise.resolve() });
    expect(logs[0]).toMatch(/backfilled 0,/);
    expect((await raw(unparsed.messageId))?.version).toBe(1);
  });

  it('skips an email that stopped waiting between the scan and the re-read (e.g. now suggested)', async () => {
    const e = makeEmail({ disposition: 'ignored' });
    await putOld(e);
    let puts = 0;
    const changed: Pick<Repos, 'emails'> = {
      // The migration calls only get and update (a spread of the class instance copies no methods).
      emails: {
        ...repos.emails,
        get: async (id) => {
          const cur = await repos.emails.get(id);
          return cur && { ...cur, disposition: 'suggested' as const };
        },
        update: (next, expected) => {
          puts++;
          return repos.emails.update(next, expected);
        },
      },
    };
    const logs: string[] = [];
    await backfillWaiting({
      ctx: ctx(),
      repos: changed,
      log: (m) => logs.push(m),
      renewLock: () => Promise.resolve(),
    });
    expect(logs[0]).toMatch(/skipped \(changed meanwhile\) 1/);
    expect(puts).toBe(0);
    expect((await raw(e.messageId))?.version).toBe(0);
  });

  it('an email dismissed while the backfill runs stays dismissed and out of the index', async () => {
    const e = makeEmail({ disposition: 'unparsed' });
    await putOld(e);
    // The Dismiss lands between the backfill's read and its write: the write loses on version, re-reads, skips.
    let raced = false;
    const racing: Pick<Repos, 'emails'> = {
      // The migration calls only get and update (a spread of the class instance copies no methods).
      emails: {
        ...repos.emails,
        get: (id) => repos.emails.get(id),
        update: async (next, expected) => {
          // Only this test's email (earlier tests leave others in the shared table).
          if (!raced && next.messageId === e.messageId) {
            raced = true;
            const cur = await repos.emails.get(next.messageId);
            if (cur) await repos.emails.update({ ...cur, dismissedAt }, cur.version);
          }
          return repos.emails.update(next, expected);
        },
      },
    };
    const logs: string[] = [];
    await backfillWaiting({ ctx: ctx(), repos: racing, log: (m) => logs.push(m), renewLock: () => Promise.resolve() });
    expect(raced).toBe(true);
    expect(logs[0]).toMatch(/skipped \(dismissed meanwhile\) 1/);
    const stored = await repos.emails.get(e.messageId);
    expect(stored?.dismissedAt).toBe(dismissedAt);
    expect((await raw(e.messageId))?.waiting).toBeUndefined();
    expect(await waitingIds('unparsed')).not.toContain(e.messageId);
  });
});
