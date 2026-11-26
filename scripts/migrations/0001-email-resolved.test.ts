import { PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  createRepos,
  createTestTables,
  localDynamoAvailable,
  type DynamoContext,
  type TestTables,
} from '@budget-helper/adapters';
import type { SourceEmail } from '@budget-helper/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import migration, { upgradeEmailItem, upgradeEmails } from './0001-email-resolved.js';

let n = 0;
function makeEmail(overrides: Partial<SourceEmail> = {}): SourceEmail {
  n++;
  return {
    messageId: `m${n}`,
    threadId: 't1',
    from: 'Alerts <alerts@example.com>',
    subject: 'You made a purchase',
    internalDate: 1_763_650_800_000 + n,
    disposition: 'unparsed',
    suggestionIds: [],
    version: 0,
    ingestedAt: '2026-11-20T15:00:00.000Z',
    ...overrides,
  };
}

describe('upgradeEmailItem', () => {
  it('turns trashedAt into resolved { at, action: trash } and sets version 2', () => {
    expect(upgradeEmailItem({ messageId: 'a', trashedAt: '2026-11-20T10:00:00.000Z', schemaVersion: 1 })).toEqual({
      messageId: 'a',
      resolved: { at: '2026-11-20T10:00:00.000Z', action: 'trash' },
      schemaVersion: 2,
    });
  });
  it('leaves an email without trashedAt unresolved', () => {
    expect(upgradeEmailItem({ messageId: 'b', dismissedAt: 'x', schemaVersion: 1 })).toEqual({
      messageId: 'b',
      dismissedAt: 'x',
      schemaVersion: 2,
    });
  });
});

const available = await localDynamoAvailable();

describe.skipIf(!available)('0001-email-resolved (DynamoDB Local)', () => {
  let t: TestTables | undefined;
  beforeAll(async () => {
    t = await createTestTables();
  }, 60_000);
  afterAll(async () => {
    await t?.drop();
  }, 60_000);

  it('upgrades version-1 emails, readable afterwards, and is idempotent', async () => {
    if (!t) throw new Error('tables not created');
    const ctx = t.ctx;
    const repos = createRepos(ctx);
    const trashed = makeEmail({ disposition: 'suggested' });
    const dismissed = makeEmail({ dismissedAt: '2026-11-21T10:00:00.000Z', version: 3 });
    const current = makeEmail({ resolved: { at: '2026-11-22T10:00:00.000Z', action: 'label' } });
    const put = (item: Record<string, unknown>) =>
      ctx.doc.send(new PutCommand({ TableName: ctx.tables.emails, Item: item }));
    await put({ ...trashed, trashedAt: '2026-11-20T10:00:00.000Z', schemaVersion: 1 });
    await put({ ...dismissed, schemaVersion: 1 });
    await repos.emails.create(current);

    const log: string[] = [];
    const run = () => migration.up({ ctx, repos, log: (m) => log.push(m), renewLock: () => Promise.resolve() });
    await run();
    expect(await repos.emails.get(trashed.messageId)).toEqual({
      ...trashed,
      resolved: { at: '2026-11-20T10:00:00.000Z', action: 'trash' },
    });
    expect(await repos.emails.get(dismissed.messageId)).toEqual(dismissed);
    expect(await repos.emails.get(current.messageId)).toEqual(current);
    expect(log).toEqual(['SourceEmails: scanned 3, upgraded 2 (1 trashed), already v2 1']);

    await run();
    expect(log[1]).toBe('SourceEmails: scanned 3, upgraded 0 (0 trashed), already v2 3');
    expect(await repos.emails.get(trashed.messageId)).toMatchObject({ resolved: { action: 'trash' } });
  });

  it('pages through the table, renewing the lock between pages', async () => {
    // Its own table set, so it doesn't depend on what the other tests left behind.
    const own = await createTestTables();
    try {
      const ctx = own.ctx;
      const repos = createRepos(ctx);
      const items = [makeEmail(), makeEmail(), makeEmail()];
      for (const e of items) {
        await ctx.doc.send(new PutCommand({ TableName: ctx.tables.emails, Item: { ...e, schemaVersion: 1 } }));
      }
      let renewals = 0;
      const log: string[] = [];
      await upgradeEmails(
        {
          ctx,
          log: (m) => log.push(m),
          renewLock: () => {
            renewals++;
            return Promise.resolve();
          },
        },
        1,
      );
      expect(renewals).toBeGreaterThanOrEqual(3);
      for (const e of items) expect(await repos.emails.get(e.messageId)).toEqual(e);
      expect(log).toEqual(['SourceEmails: scanned 3, upgraded 3 (0 trashed), already v2 0']);
    } finally {
      await own.drop();
    }
  }, 60_000);

  it('never overwrites a version-1 email that another writer changed after the scan', async () => {
    // Its own table set, so the other tests' items don't matter.
    const own = await createTestTables();
    try {
      const e = makeEmail({ version: 3 });
      const put = (item: Record<string, unknown>) =>
        own.ctx.doc.send(new PutCommand({ TableName: own.ctx.tables.emails, Item: item }));
      await put({ ...e, schemaVersion: 1 });
      // Old (v1) code dismisses and trashes the email between the migration's scan and its put.
      const changed = {
        ...e,
        version: 4,
        dismissedAt: '2026-11-23T10:00:00.000Z',
        trashedAt: '2026-11-23T10:00:00.000Z',
      };
      let raced = false;
      const racing: DynamoContext = {
        tables: own.ctx.tables,
        doc: {
          send: async (cmd: unknown) => {
            if (cmd instanceof PutCommand && !raced) {
              raced = true;
              await put({ ...changed, schemaVersion: 1 });
            }
            return own.ctx.doc.send(cmd as never);
          },
        } as unknown as DynamoContext['doc'],
      };
      await expect(
        upgradeEmails({ ctx: racing, log: () => undefined, renewLock: () => Promise.resolve() }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      // The other writer's change survived; a re-run upgrades it with its trashedAt.
      await upgradeEmails({ ctx: own.ctx, log: () => undefined, renewLock: () => Promise.resolve() });
      const { trashedAt, ...rest } = changed;
      expect(await createRepos(own.ctx).emails.get(e.messageId)).toEqual({
        ...rest,
        resolved: { at: trashedAt, action: 'trash' },
      });
    } finally {
      await own.drop();
    }
  }, 60_000);
});
