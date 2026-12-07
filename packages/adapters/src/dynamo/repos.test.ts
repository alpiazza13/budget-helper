// Integration tests against DynamoDB Local (see testing.ts for skip/required behavior).
import { AlreadyExistsError, NotFoundError, VersionConflictError } from '@budget-helper/app-services';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../ids.js';
import { createRepos, type Repos } from '../persistence.js';
import { InvalidCursorError, SchemaVersionError } from './item.js';
import { makeEmail, makeSuggestion } from './test-data.js';
import { createTestTables, localDynamoAvailable, type TestTables } from './testing.js';

const available = await localDynamoAvailable();

describe.skipIf(!available)('DynamoDB repositories (DynamoDB Local)', () => {
  let t: TestTables | undefined;
  let repos: Repos;

  beforeAll(async () => {
    t = await createTestTables();
    repos = createRepos(t.ctx);
  }, 60_000);

  const tables = () => {
    if (!t) throw new Error('tables not created');
    return t;
  };

  afterAll(async () => {
    await t?.drop();
  }, 60_000);

  describe('Users', () => {
    it('puts, gets case-insensitively, lists and removes', async () => {
      const createdAt = '2026-11-22T10:00:00.000Z';
      await repos.users.put({ email: 'B@Example.com', permissions: ['read'], createdAt, addedBy: 'cli' });
      await repos.users.put({ email: 'a@example.com', permissions: ['read', 'write'], createdAt, addedBy: 'cli' });
      expect((await repos.users.get('b@EXAMPLE.com'))?.email).toBe('b@example.com');
      expect((await repos.users.list()).map((u) => u.email)).toEqual(['a@example.com', 'b@example.com']);
      expect(await repos.users.remove('A@example.com')).toBe(true);
      expect(await repos.users.remove('a@example.com')).toBe(false);
      expect(await repos.users.get('a@example.com')).toBeUndefined();
    });

    it('records a login only for an existing user, never re-creating a removed one', async () => {
      const createdAt = '2026-11-22T10:00:00.000Z';
      await repos.users.put({ email: 'login@example.com', permissions: ['read'], createdAt, addedBy: 'cli' });
      expect(await repos.users.recordLogin('Login@Example.com', '2026-11-23T09:00:00.000Z')).toBe(true);
      expect(await repos.users.get('login@example.com')).toEqual({
        email: 'login@example.com',
        permissions: ['read'],
        createdAt,
        addedBy: 'cli',
        lastLoginAt: '2026-11-23T09:00:00.000Z',
      });

      await repos.users.remove('login@example.com');
      expect(await repos.users.recordLogin('login@example.com', '2026-11-23T09:05:00.000Z')).toBe(false);
      expect(await repos.users.get('login@example.com')).toBeUndefined();
    });
  });

  describe('SourceEmails', () => {
    it('creates once, updates only existing emails, and pages by disposition newest first', async () => {
      const e1 = makeEmail({ disposition: 'unparsed', internalDate: 1000 });
      const e2 = makeEmail({ disposition: 'unparsed', internalDate: 3000, to: 'inbox@example.com' });
      const e3 = makeEmail({ disposition: 'unparsed', internalDate: 2000 });
      for (const e of [e1, e2, e3]) await repos.emails.create(e);

      await expect(repos.emails.create(e1)).rejects.toBeInstanceOf(AlreadyExistsError);
      expect(await repos.emails.exists(e1.messageId)).toBe(true);
      expect(await repos.emails.exists('missing')).toBe(false);
      expect(await repos.emails.get(e2.messageId)).toEqual(e2);

      const dismissed = await repos.emails.update({ ...e1, dismissedAt: '2026-11-22T10:00:00.000Z' }, 0);
      expect(dismissed.version).toBe(1);
      expect(await repos.emails.get(e1.messageId)).toEqual(dismissed);
      // A writer that read version 0 (e.g. resolving racing dismiss) loses instead of overwriting dismissedAt.
      const resolved = { at: '2026-11-22T10:00:01.000Z', action: 'label' as const };
      await expect(repos.emails.update({ ...e1, resolved }, 0)).rejects.toBeInstanceOf(VersionConflictError);
      // The nested `resolved` record round-trips (schema version 2).
      const labeled = await repos.emails.update({ ...dismissed, resolved }, 1);
      expect(await repos.emails.get(e1.messageId)).toEqual(labeled);
      await expect(repos.emails.update(makeEmail(), 0)).rejects.toBeInstanceOf(NotFoundError);

      const first = await repos.emails.listByDisposition('unparsed', { limit: 2 });
      expect(first.items.map((e) => e.internalDate)).toEqual([3000, 2000]);
      expect(first.cursor).toBeDefined();
      const second = await repos.emails.listByDisposition('unparsed', { limit: 2, cursor: first.cursor });
      expect(second.items.map((e) => e.internalDate)).toEqual([1000]);

      // A suggestions cursor (or a tampered one) is refused before reaching DynamoDB.
      const tampered = Buffer.from(JSON.stringify({ messageId: 'x' })).toString('base64url');
      await expect(repos.emails.listByDisposition('unparsed', { cursor: tampered })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
      // A valid cursor from another disposition's listing is refused too.
      await expect(repos.emails.listByDisposition('ignored', { cursor: first.cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    });

    it('filters by dismissed, filling a page across several queries and paging on', async () => {
      // Newest first: 9..1. Dismissed: 9, 8, 7, 5 (a run of dismissed ones ahead of the waiting ones).
      const dismissedAt = '2026-11-22T10:00:00.000Z';
      for (let n = 1; n <= 9; n++) {
        await repos.emails.create(
          makeEmail({
            disposition: 'ignored',
            internalDate: n * 1000,
            ...([9, 8, 7, 5].includes(n) && { dismissedAt }),
          }),
        );
      }
      const dates = (p: { items: { internalDate: number }[] }) => p.items.map((e) => e.internalDate / 1000);

      const first = await repos.emails.listByDisposition('ignored', { limit: 2 }, { dismissed: false });
      expect(dates(first)).toEqual([6, 4]);
      expect(first.cursor).toBeDefined();
      const second = await repos.emails.listByDisposition(
        'ignored',
        { limit: 2, cursor: first.cursor },
        { dismissed: false },
      );
      expect(dates(second)).toEqual([3, 2]);
      const third = await repos.emails.listByDisposition(
        'ignored',
        { limit: 2, cursor: second.cursor },
        { dismissed: false },
      );
      expect(dates(third)).toEqual([1]);

      const done = await repos.emails.listByDisposition('ignored', { limit: 10 }, { dismissed: true });
      expect(dates(done)).toEqual([9, 8, 7, 5]);
      expect(dates(await repos.emails.listByDisposition('ignored', { limit: 10 }))).toHaveLength(9);
    });

    it('refuses a version-1 email (trashedAt) until pnpm migrate has run', async () => {
      const e = makeEmail();
      const { ctx } = tables();
      await ctx.doc.send(
        new PutCommand({
          TableName: ctx.tables.emails,
          Item: { ...e, trashedAt: '2026-11-22T10:00:00.000Z', schemaVersion: 1 },
        }),
      );
      await expect(repos.emails.get(e.messageId)).rejects.toBeInstanceOf(SchemaVersionError);
    });
  });

  describe('Suggestions', () => {
    it('creates once and round-trips the full record', async () => {
      const s = makeSuggestion({ dedupeKey: undefined, warnings: [{ code: 'needs_review', opIndex: 0 }] });
      await repos.suggestions.create(s);
      await expect(repos.suggestions.create(s)).rejects.toBeInstanceOf(AlreadyExistsError);
      expect(await repos.suggestions.get(s.id)).toEqual(s);
    });

    it('applies conditional version updates: one of two concurrent writers wins', async () => {
      const s = makeSuggestion();
      await repos.suggestions.create(s);

      const stored = await repos.suggestions.update({ ...s, confidence: 0.5 }, 0);
      expect(stored.version).toBe(1);
      expect((await repos.suggestions.get(s.id))?.version).toBe(1);

      // Two users both loaded version 1.
      const results = await Promise.allSettled([
        repos.suggestions.update({ ...stored, confidence: 0.1 }, 1),
        repos.suggestions.update({ ...stored, confidence: 0.2 }, 1),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected');
      expect(rejected?.reason).toBeInstanceOf(VersionConflictError);
      expect((await repos.suggestions.get(s.id))?.version).toBe(2);

      // A stale version, and an update of a suggestion that was never created.
      await expect(repos.suggestions.update(stored, 1)).rejects.toBeInstanceOf(VersionConflictError);
      await expect(repos.suggestions.update(makeSuggestion(), 0)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('lists by status newest first, with paging', async () => {
      const mk = (createdAt: string) => makeSuggestion({ status: 'publish_failed', createdAt, updatedAt: createdAt });
      const old = mk('2026-11-01T00:00:00.000Z');
      const mid = mk('2026-11-02T00:00:00.000Z');
      const recent = mk('2026-11-03T00:00:00.000Z');
      for (const s of [mid, old, recent]) await repos.suggestions.create(s);

      const p1 = await repos.suggestions.listByStatus('publish_failed', { limit: 2 });
      expect(p1.items.map((s) => s.id)).toEqual([recent.id, mid.id]);
      const p2 = await repos.suggestions.listByStatus('publish_failed', { limit: 2, cursor: p1.cursor });
      expect(p2.items.map((s) => s.id)).toEqual([old.id]);
      expect(p2.cursor).toBeUndefined();
      await expect(repos.suggestions.listByStatus('pending', { cursor: p1.cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    });

    it('lists only "Ask partner" suggestions, filling the page past many unflagged ones (item 4)', async () => {
      const flag = { at: '2026-11-25T00:00:00.000Z', by: 'you@example.com' };
      const mk = (day: number, flagged: boolean) => {
        const createdAt = `2026-10-${String(day).padStart(2, '0')}T00:00:00.000Z`;
        return makeSuggestion({ createdAt, updatedAt: createdAt, ...(flagged && { askPartner: flag }) });
      };
      const olderFlagged = mk(1, true);
      const newerFlagged = mk(2, true);
      const unflagged = Array.from({ length: 60 }, (_, i) => mk(3 + (i % 25), false));
      for (const s of [olderFlagged, newerFlagged, ...unflagged]) await repos.suggestions.create(s);
      // Newer than both flagged ones, so DynamoDB's Limit (applied before the filter) is used up by unflagged items.
      const nov = makeSuggestion({ askPartner: { ...flag, question: 'Which one?' } });
      await repos.suggestions.create(nov);

      const all = await repos.suggestions.listByStatus('pending', { limit: 50 }, { askPartner: true });
      expect(all.items.map((s) => s.id)).toEqual([nov.id, newerFlagged.id, olderFlagged.id]);
      expect(all.items[0]?.askPartner).toEqual({ ...flag, question: 'Which one?' });

      const p1 = await repos.suggestions.listByStatus('pending', { limit: 2 }, { askPartner: true });
      expect(p1.items.map((s) => s.id)).toEqual([nov.id, newerFlagged.id]);
      const p2 = await repos.suggestions.listByStatus('pending', { limit: 2, cursor: p1.cursor }, { askPartner: true });
      expect(p2.items.map((s) => s.id)).toEqual([olderFlagged.id]);
      expect(p2.cursor).toBeUndefined();
      // One at a time: each page's cursor is the last kept match, so nothing is skipped.
      const walked: string[] = [];
      let cursor: string | undefined;
      do {
        const p = await repos.suggestions.listByStatus('pending', { limit: 1, cursor }, { askPartner: true });
        walked.push(...p.items.map((s) => s.id));
        cursor = p.cursor;
      } while (cursor !== undefined);
      expect(walked).toEqual([nov.id, newerFlagged.id, olderFlagged.id]);
      // Unfiltered listing unchanged.
      expect((await repos.suggestions.listByStatus('pending', { limit: 100 })).items.length).toBeGreaterThanOrEqual(63);
    });

    it('finds by dedupe key; suggestions without a key stay out of the index', async () => {
      const key = `venmo:self:partner:1250:2026-11-20:${newId()}`;
      const withKey = makeSuggestion({ kind: 'reimbursement', dedupeKey: key });
      const withoutKey = makeSuggestion();
      await repos.suggestions.create(withKey);
      await repos.suggestions.create(withoutKey);
      // The GSI is eventually consistent (instant on DynamoDB Local); see SuggestionsRepo.findByDedupeKey.
      expect((await repos.suggestions.findByDedupeKey(key)).map((s) => s.id)).toEqual([withKey.id]);
      expect(await repos.suggestions.findByDedupeKey('venmo:none')).toEqual([]);
    });

    it('refuses an item stored with another schemaVersion', async () => {
      const s = makeSuggestion();
      const { ctx } = tables();
      await ctx.doc.send(new PutCommand({ TableName: ctx.tables.suggestions, Item: { ...s, schemaVersion: 99 } }));
      await expect(repos.suggestions.get(s.id)).rejects.toBeInstanceOf(SchemaVersionError);
    });
  });

  describe('Interactions', () => {
    it('appends and lists oldest first, keeping same-millisecond actions apart', async () => {
      const suggestionId = newId();
      const at = '2026-11-22T10:00:00.000Z';
      const base = { suggestionId, userEmail: 'you@example.com' };
      const edit = { ...base, id: newId(), at, action: 'edit' as const, before: { a: 1 }, after: { a: 2 } };
      const approve = { ...base, id: newId(), at, action: 'approve' as const };
      const reject = { ...base, id: newId(), at: '2026-11-22T09:00:00.000Z', action: 'reject' as const, note: 'dup' };
      for (const i of [approve, edit, reject]) await repos.interactions.append(i);
      await expect(repos.interactions.append(edit)).rejects.toBeInstanceOf(AlreadyExistsError);
      expect((await repos.interactions.listForSuggestion(suggestionId)).map((i) => i.action)).toEqual([
        'reject',
        'edit',
        'approve',
      ]);
    });
  });

  describe('Memory', () => {
    it('returns the latest entries for a key, newest first', async () => {
      const key = `merchant#cafe ${newId()}`;
      const row = { date: '2026-11-20', description: 'Coffee', category: 'Food', method: 'Card A', priceCents: 450 };
      const at = (d: string) => `2026-11-${d}T10:00:00.000Z`;
      for (const d of ['18', '20', '19']) {
        await repos.memory.put({ key, at: at(d), tabKey: 'spending', row, suggestionId: newId() });
      }
      // Same millisecond, different suggestion: both kept.
      await repos.memory.put({ key, at: at('20'), tabKey: 'spending', row, suggestionId: newId() });
      const latest = await repos.memory.latest(key, 3);
      expect(latest.map((m) => m.at)).toEqual([at('20'), at('20'), at('19')]);

      // Two rows of one split suggestion in the same millisecond (issue #39): both kept.
      const split = 'merchant#split';
      const sid = newId();
      await repos.memory.put({ key: split, at: at('21'), tabKey: 'spending', row, suggestionId: sid });
      await repos.memory.put({ key: split, at: at('21'), tabKey: 'partner_spending', row, suggestionId: sid });
      expect((await repos.memory.latest(split)).map((m) => m.tabKey).sort()).toEqual(['partner_spending', 'spending']);
      expect(await repos.memory.latest('calcio-team#nobody')).toEqual([]);
    });
  });

  describe('ParsingRules', () => {
    it('versions rules with exactly one active version', async () => {
      expect(await repos.rules.getActive()).toBeUndefined();
      const createdAt = '2026-11-22T10:00:00.000Z';
      const v1 = await repos.rules.createVersion({ text: 'rules one', createdBy: 'cli', createdAt });
      const v2 = await repos.rules.createVersion({ text: 'rules two', createdBy: 'cli', createdAt });
      expect([v1.version, v2.version]).toEqual([1, 2]);
      expect((await repos.rules.getActive())?.text).toBe('rules two');
      expect((await repos.rules.getVersion(1))?.active).toBe(false);
      expect((await repos.rules.list()).map((r) => [r.version, r.active])).toEqual([
        [2, true],
        [1, false],
      ]);

      // Two concurrent new versions: one wins, and still only one version is active.
      const results = await Promise.allSettled([
        repos.rules.createVersion({ text: 'a', createdBy: 'cli', createdAt }),
        repos.rules.createVersion({ text: 'b', createdBy: 'cli', createdAt }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(VersionConflictError);
      expect((await repos.rules.list()).filter((r) => r.active).map((r) => r.version)).toEqual([3]);
    });
  });

  describe('Meta', () => {
    it('stores the sync cursor, vocab cache and applied migrations', async () => {
      expect(await repos.meta.getSyncCursor()).toBeUndefined();
      const cursor = { historyId: '12345', lastRunAt: '2026-11-22T10:00:00.000Z' };
      await repos.meta.putSyncCursor(cursor);
      expect(await repos.meta.getSyncCursor()).toEqual(cursor);

      const vocab = {
        tabKey: 'calcio' as const,
        categories: ['A', 'B'],
        categorySource: 'dropdown' as const,
        methods: ['M'],
        fetchedAt: '2026-11-22T10:00:00.000Z',
      };
      await repos.meta.putVocab(vocab);
      expect(await repos.meta.getVocab('calcio')).toEqual(vocab);
      expect(await repos.meta.getVocab('spending')).toBeUndefined();

      // The grocery store list cache (issue #43): its own item, read and written whole.
      expect(await repos.meta.getGroceryStores()).toBeUndefined();
      const stores = { stores: ['corner grocer', "market & co's"], fetchedAt: '2026-11-22T10:00:00.000Z' };
      await repos.meta.putGroceryStores(stores);
      expect(await repos.meta.getGroceryStores()).toEqual(stores);
      await repos.meta.putGroceryStores({ ...stores, stores: [] });
      expect((await repos.meta.getGroceryStores())?.stores).toEqual([]);
      // A version-1 item (before the dropdown lists) is refused; tab-lists.ts reads that as a cache miss.
      const { ctx } = tables();
      await ctx.doc.send(
        new PutCommand({
          TableName: ctx.tables.meta,
          Item: {
            pk: 'vocab#spending',
            schemaVersion: 1,
            tabKey: 'spending',
            categories: ['A'],
            fetchedAt: vocab.fetchedAt,
          },
        }),
      );
      await expect(repos.meta.getVocab('spending')).rejects.toBeInstanceOf(SchemaVersionError);

      await repos.meta.recordMigration({ id: '0002-b', appliedAt: '2026-11-22T10:00:00.000Z' });
      await repos.meta.recordMigration({ id: '0001-a', appliedAt: '2026-11-22T10:00:00.000Z' });
      await expect(
        repos.meta.recordMigration({ id: '0001-a', appliedAt: '2026-11-22T11:00:00.000Z' }),
      ).rejects.toBeInstanceOf(AlreadyExistsError);
      // Lock items share the table and must not show up as migrations.
      const lease = await repos.lock.acquire('migrate', 1000);
      expect((await repos.meta.listMigrations()).map((m) => m.id)).toEqual(['0001-a', '0002-b']);
      if (lease) await repos.lock.release(lease);
    });

    it('counts AI calls per day atomically: concurrent callers never pass the daily limit', async () => {
      expect(await repos.meta.getAiUsage('2026-11-24')).toBeUndefined();
      const results = await Promise.all(Array.from({ length: 10 }, () => repos.meta.takeAiCall('2026-11-24', 3)));
      expect(results.filter(Boolean)).toHaveLength(3);
      expect(await repos.meta.getAiUsage('2026-11-24')).toEqual({ date: '2026-11-24', calls: 3 });
      expect(await repos.meta.takeAiCall('2026-11-25', 3)).toBe(true);
      expect(await repos.meta.takeAiCall('2026-11-25', 0)).toBe(false);
      await expect(repos.meta.takeAiCall('11/25/2026', 3)).rejects.toThrow();
    });

    it('records a Sync-now request only outside the cooldown; concurrent requests: exactly one wins', async () => {
      expect(await repos.meta.getSyncRequest()).toBeUndefined();
      const at = (m: number) => new Date(Date.UTC(2026, 10, 24, 12, m)).toISOString();
      const req = (m: number, n: number) => ({ requestedAt: at(m), runId: `01JRVN${String(n).padStart(20, '0')}` });
      const first = await Promise.all(
        Array.from({ length: 5 }, (_, n) => repos.meta.takeSyncRequest(req(0, n), at(-5))),
      );
      expect(first.filter(Boolean)).toHaveLength(1);
      // 3 minutes later, the cooldown (notAfter = now − 5 min) refuses; 6 minutes later it is taken.
      expect(await repos.meta.takeSyncRequest(req(3, 9), at(-2))).toBe(false);
      expect(await repos.meta.takeSyncRequest(req(6, 9), at(1))).toBe(true);
      expect(await repos.meta.getSyncRequest()).toEqual(req(6, 9));
    });

    it('versions each Meta kind separately: a newer sync cursor never blocks reading migration records', async () => {
      const { ctx } = tables();
      await ctx.doc.send(
        new PutCommand({ TableName: ctx.tables.meta, Item: { pk: 'sync#gmail', historyId: '1', schemaVersion: 2 } }),
      );
      await expect(repos.meta.getSyncCursor()).rejects.toBeInstanceOf(SchemaVersionError);
      expect((await repos.meta.listMigrations()).map((m) => m.id)).toEqual(['0001-a', '0002-b']);
    });
  });
});
