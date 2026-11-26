// The waiting list (byWaiting, item 3 before Stage 8, ADR-0024), against DynamoDB Local with its own tables.
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { SourceEmail } from '@budget-helper/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepos, type Repos } from '../persistence.js';
import { EMAILS_SCHEMA_VERSION, waitingKey } from './emails-repo.js';
import { InvalidCursorError } from './item.js';
import { makeEmail } from './test-data.js';
import { createTestTables, localDynamoAvailable, type TestTables } from './testing.js';

const available = await localDynamoAvailable();
const dismissedAt = '2026-11-22T10:00:00.000Z';
const resolved = { at: '2026-11-22T10:00:01.000Z', action: 'label' as const };

describe('waitingKey', () => {
  it('is the disposition for a waiting email that is not dismissed, and absent otherwise', () => {
    expect(waitingKey(makeEmail({ disposition: 'unparsed' }))).toEqual({ waiting: 'unparsed' });
    expect(waitingKey(makeEmail({ disposition: 'ignored' }))).toEqual({ waiting: 'ignored' });
    expect(waitingKey(makeEmail({ disposition: 'unreadable' }))).toEqual({ waiting: 'unreadable' });
    // Resolving alone doesn't take an email out of Needs attention: only Dismiss does.
    expect(waitingKey(makeEmail({ disposition: 'ignored', resolved }))).toEqual({ waiting: 'ignored' });
    expect(waitingKey(makeEmail({ disposition: 'unparsed', dismissedAt }))).toEqual({});
    expect(waitingKey(makeEmail({ disposition: 'suggested' }))).toEqual({});
  });
});

describe.skipIf(!available)('SourceEmails waiting list (DynamoDB Local)', () => {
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
  const rawItem = async (messageId: string) =>
    (await ctx().doc.send(new GetCommand({ TableName: ctx().tables.emails, Key: { messageId } }))).Item;
  const ids = (p: { items: SourceEmail[] }) => p.items.map((e) => e.messageId);

  it('derives waiting on create and every update, and never returns it', async () => {
    const e = makeEmail({ disposition: 'unparsed' });
    await repos.emails.create(e);
    expect((await rawItem(e.messageId))?.waiting).toBe('unparsed');
    expect(await repos.emails.get(e.messageId)).toEqual(e);
    expect(Object.keys((await repos.emails.get(e.messageId)) ?? {})).not.toContain('waiting');

    // Any other update (here: resolving) keeps it in the index.
    const r = await repos.emails.update({ ...e, resolved }, 0);
    expect((await rawItem(e.messageId))?.waiting).toBe('unparsed');
    expect(ids(await repos.emails.listByDisposition('unparsed', {}, { dismissed: false }))).toContain(e.messageId);

    // Dismissing takes it out; it is then listed as dismissed only.
    await repos.emails.update({ ...r, dismissedAt }, r.version);
    expect((await rawItem(e.messageId))?.waiting).toBeUndefined();
    expect(ids(await repos.emails.listByDisposition('unparsed', {}, { dismissed: false }))).not.toContain(e.messageId);
    expect(ids(await repos.emails.listByDisposition('unparsed', {}, { dismissed: true }))).toContain(e.messageId);

    // A suggested email is never waiting.
    const s = makeEmail({ disposition: 'suggested' });
    await repos.emails.create(s);
    expect((await rawItem(s.messageId))?.waiting).toBeUndefined();
  });

  it('a caller-supplied waiting attribute is refused (strict schema), so only the repo sets it', async () => {
    const e = { ...makeEmail({ disposition: 'ignored' }), waiting: 'suggested' } as SourceEmail;
    await expect(repos.emails.create(e)).rejects.toThrow(/unrecognized_keys/);
  });

  it('finds a waiting email behind 300 dismissed newer ones on the first page', async () => {
    // The item-3 example: a year of dismissed receipts, and one older email still waiting.
    const old = makeEmail({ disposition: 'ignored', internalDate: 1_000 });
    await repos.emails.create(old);
    const { doc, tables } = ctx();
    // Written directly (300 puts through the repo would just be slower); the same item shape the repo writes.
    await Promise.all(
      Array.from({ length: 300 }, (_, n) => {
        const d = makeEmail({ disposition: 'ignored', internalDate: 10_000 + n, dismissedAt });
        return doc.send(
          new PutCommand({ TableName: tables.emails, Item: { ...d, schemaVersion: EMAILS_SCHEMA_VERSION } }),
        );
      }),
    );
    const page = await repos.emails.listByDisposition('ignored', { limit: 50 }, { dismissed: false });
    expect(ids(page)).toEqual([old.messageId]);
    expect(page.cursor).toBeUndefined();
  });

  it('pages the waiting list newest first, and keeps the two indexes’ cursors apart', async () => {
    const made = [3000, 1000, 2000].map((d) => makeEmail({ disposition: 'unreadable', internalDate: d }));
    for (const e of made) await repos.emails.create(e);
    const dates = (p: { items: SourceEmail[] }) => p.items.map((e) => e.internalDate);

    const first = await repos.emails.listByDisposition('unreadable', { limit: 2 }, { dismissed: false });
    expect(dates(first)).toEqual([3000, 2000]);
    expect(first.cursor).toBeDefined();
    const second = await repos.emails.listByDisposition(
      'unreadable',
      { limit: 2, cursor: first.cursor },
      { dismissed: false },
    );
    expect(dates(second)).toEqual([1000]);

    // A byWaiting cursor isn't a byDisposition one (and the other way round), nor another disposition's.
    await expect(repos.emails.listByDisposition('unreadable', { cursor: first.cursor })).rejects.toBeInstanceOf(
      InvalidCursorError,
    );
    const all = await repos.emails.listByDisposition('unreadable', { limit: 1 });
    await expect(
      repos.emails.listByDisposition('unreadable', { cursor: all.cursor }, { dismissed: false }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      repos.emails.listByDisposition('ignored', { cursor: first.cursor }, { dismissed: false }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('suggested emails with dismissed=false still use byDisposition (unchanged behavior)', async () => {
    const s = makeEmail({ disposition: 'suggested', internalDate: 5 });
    await repos.emails.create(s);
    expect(ids(await repos.emails.listByDisposition('suggested', {}, { dismissed: false }))).toContain(s.messageId);
  });
});
