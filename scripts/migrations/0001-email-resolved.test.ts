import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { createRepos, createTestTables, localDynamoAvailable, type TestTables } from '@budget-helper/adapters';
import type { SourceEmail } from '@budget-helper/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import migration, { upgradeEmailItem } from './0001-email-resolved.js';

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
});
