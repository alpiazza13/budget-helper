import type { Operation, RowRef, Suggestion } from '@budget-helper/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoogleApiError } from './ports/google.js';
import { PUBLISH_LOCK_TTL_MS, PublishService, publishLockName, sheetLockName } from './publish-service.js';
import { ServiceError } from './service-error.js';
import { USER, appendOp, email, sid, spendingRow, suggestion, T0 } from './testing/builders.js';
import {
  CapturingLogger,
  FakeClock,
  FakeEmails,
  FakeInteractions,
  FakeLock,
  FakeMail,
  FakeMemory,
  FakeSheetBook,
  FakeSuggestions,
  testIds,
} from './testing/fakes.js';

let clock: FakeClock;
let suggestions: FakeSuggestions;
let emails: FakeEmails;
let interactions: FakeInteractions;
let memory: FakeMemory;
let sheets: FakeSheetBook;
let mail: FakeMail;
let lock: FakeLock;
let logger: CapturingLogger;

const service = () =>
  new PublishService({
    suggestions,
    emails,
    interactions,
    memory,
    sheets,
    mail,
    lock,
    clock,
    logger,
    newId: testIds('01JNTR'),
  });

beforeEach(() => {
  clock = new FakeClock(Date.parse(T0));
  suggestions = new FakeSuggestions();
  emails = new FakeEmails();
  interactions = new FakeInteractions();
  memory = new FakeMemory();
  sheets = new FakeSheetBook();
  mail = new FakeMail();
  lock = new FakeLock(clock);
  logger = new CapturingLogger();
  // The tab already has rows 2–4.
  for (let r = 2; r <= 4; r++)
    sheets.type('spending', r, spendingRow({ description: `Old ${r}`, priceCents: r * 100 }));
});

async function store(s: Suggestion, withEmail = true): Promise<Suggestion> {
  await suggestions.create(s);
  if (withEmail) {
    for (const m of s.sourceMessageIds) await emails.create(email(m, { suggestionIds: [s.id] }));
  }
  return s;
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof ServiceError ? e.code : String(e);
  }
};

describe('approve', () => {
  it('writes the append to the next empty row once, records the interaction, memory and trash', async () => {
    const s = await store(suggestion(1));
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('published');
    expect(out.publishedAt).toBe(T0);
    expect(out.opStatus).toEqual([{ index: 0, state: 'done', rowNumber: 5 }]);
    expect(sheets.row('spending', 5)).toEqual(spendingRow());
    expect(sheets.writes).toHaveLength(1);
    expect(interactions.items.map((i) => i.action)).toEqual(['approve']);
    expect(interactions.items[0]?.userEmail).toBe(USER.email);
    expect(memory.entries.get('merchant#corner deli')?.[0]?.row).toEqual(spendingRow());
    // The fake mailbox resolves with `none` by default: logged, nothing done in Gmail.
    expect(logger.lines.some((l) => l.event === 'email.would_resolve' && l.fields?.messageId === 'm1')).toBe(true);
    expect((await emails.get('m1'))?.resolved).toBeUndefined();
    // Locks released.
    expect(lock.held.size).toBe(0);
  });

  it('a calcio approval is remembered under its team, with the venue as approved (Stage 5c)', async () => {
    const row = { date: '2026-11-19', durationMinutes: 45, location: 'Field B', priceCents: 0, notes: 'elders match' };
    const s = await store(
      suggestion(1, {
        kind: 'calcio',
        calcioTeam: 'elders',
        parsedEvent: { type: 'calcio_log', text: 'x', sentAt: T0, sentDate: '2026-11-20' },
        operations: [{ type: 'append', tabKey: 'calcio', row: { ...row, location: 'unknown' } }],
      }),
    );
    const out = await service().approve(s.id, 0, USER, [{ type: 'append', tabKey: 'calcio', row }]);
    expect(out.status).toBe('published');
    expect(memory.entries.get('calcio-team#elders')?.[0]).toMatchObject({ tabKey: 'calcio', row, suggestionId: s.id });
    expect([...memory.entries.keys()]).toEqual(['calcio-team#elders']);
  });

  it('publishes edited operations, validated against the strict schemas', async () => {
    const s = await store(suggestion(1));
    const edited = [appendOp({ description: 'Deli lunch', category: 'Lunch' })];
    const out = await service().approve(s.id, 0, USER, edited);
    expect(out.operations).toEqual(edited);
    expect(sheets.row('spending', 5)).toMatchObject({ description: 'Deli lunch', category: 'Lunch' });
    expect(out.aiOperations).toEqual(s.aiOperations);
  });

  it('refuses a stale version, a non-pending suggestion, and unpublishable operations, changing nothing', async () => {
    const s = await store(suggestion(1));
    expect(await codeOf(service().approve(s.id, 3, USER))).toBe('version_conflict');
    expect(await codeOf(service().approve(sid(9), 0, USER))).toBe('not_found');
    expect(await codeOf(service().approve(s.id, 0, USER, []))).toBe('validation_failed');
    const adjust: Operation = { type: 'adjust', tabKey: 'spending', deltaCents: -100 };
    expect(await codeOf(service().approve(s.id, 0, USER, [adjust]))).toBe('validation_failed');
    await store(suggestion(2, { status: 'rejected' }));
    expect(await codeOf(service().approve(sid(2), 0, USER))).toBe('invalid_state');
    expect(sheets.writes).toHaveLength(0);
    expect((await suggestions.get(s.id))?.status).toBe('pending');
  });

  it('refuses a groceries row with a blank Period, stored or edited, until the store is filled in (issue #43)', async () => {
    const groceries = appendOp({ description: 'groceries' });
    const s = await store(suggestion(1, { operations: [groceries] }));
    const refused = await service()
      .approve(s.id, 0, USER)
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ServiceError);
    expect((refused as ServiceError).details).toEqual({
      problems: [{ code: 'groceries_without_period', opIndex: 0 }],
    });
    expect(await codeOf(service().approve(s.id, 0, USER, [groceries]))).toBe('validation_failed');
    expect(sheets.writes).toHaveLength(0);
    // Any store will do, listed or not (owner decision D2).
    const out = await service().approve(s.id, 0, USER, [appendOp({ description: 'groceries', period: 'Anywhere' })]);
    expect(out.status).toBe('published');
  });

  it('a retry is not refused for a blank groceries Period: rows already written must be able to finish', async () => {
    const s = await store(
      suggestion(1, { status: 'publish_failed', operations: [appendOp({ description: 'groceries' })] }),
    );
    expect((await service().retry(s.id, 0, USER)).status).toBe('published');
  });

  it('a fallback suggestion with only a draft is refused until approved with the completed append', async () => {
    const s = await store(
      suggestion(1, {
        kind: 'fallback',
        operations: [],
        aiOperations: [],
        draft: { description: 'Whole Foods', category: 'Groceries' },
      }),
    );
    expect(await codeOf(service().approve(s.id, 0, USER))).toBe('validation_failed');
    const out = await service().approve(s.id, 0, USER, [appendOp({ description: 'Whole Foods', priceCents: 1500 })]);
    expect(out.status).toBe('published');
  });

  it('refuses with sheet_busy while another publish holds the tab, changing nothing', async () => {
    const s = await store(suggestion(1));
    await lock.acquire(sheetLockName('spending'), PUBLISH_LOCK_TTL_MS);
    expect(await codeOf(service().approve(s.id, 0, USER))).toBe('sheet_busy');
    expect((await suggestions.get(s.id))?.status).toBe('pending');
    expect(lock.held.has(publishLockName(s.id))).toBe(false);
  });

  describe('an MFA money row (issue #40)', () => {
    const mfa = {
      type: 'append' as const,
      tabKey: 'mfa_money' as const,
      row: {
        item: 'Corner Deli',
        date: '2026-11-20',
        priceCents: 2350,
        whoPaid: 'First Last',
        owesCents: [783, 783, null] as [number, number, null],
      },
    };

    it('a card purchase kept on Spending and added to MFA money: both written, only the Spending row remembered', async () => {
      const s = await store(suggestion(1));
      const out = await service().approve(s.id, 0, USER, [appendOp(), mfa]);
      expect(out.status).toBe('published');
      expect(sheets.row('spending', 5)).toEqual(spendingRow());
      expect(sheets.row('mfa_money', 2)).toEqual(mfa.row);
      expect(out.opStatus).toEqual([
        { index: 0, state: 'done', rowNumber: 5 },
        { index: 1, state: 'done', rowNumber: 2 },
      ]);
      expect(memory.entries.get('merchant#corner deli')?.map((e) => e.tabKey)).toEqual(['spending']);
    });

    it('a retry finds an MFA row whose response was lost (owes amounts compared cell by cell)', async () => {
      const s = await store(suggestion(1, { operations: [mfa], aiOperations: [mfa] }));
      sheets.afterWrite = () => new GoogleApiError('sheets', 'writeRow', 503, 'UNAVAILABLE');
      expect((await service().approve(s.id, 0, USER)).status).toBe('publish_failed');
      sheets.afterWrite = undefined;
      clock.advance(PUBLISH_LOCK_TTL_MS + 1);
      const out = await service().retry(s.id, (await suggestions.get(s.id))?.version ?? 0, USER);
      expect(out.status).toBe('published');
      expect(sheets.writes).toHaveLength(1);
    });

    it('its header is checked with the configured owes headers: a mismatch writes nothing on any tab', async () => {
      const s = await store(suggestion(1));
      const swapped = [
        'Item',
        'Date',
        'Price',
        'Who Paid',
        'Friend One owes First Last',
        'Partner Name owes First Last',
        'Partner Name owes Friend One',
        'notes',
      ];
      sheets.headers.set('mfa_money', swapped);
      const out = await service().approve(s.id, 0, USER, [appendOp(), mfa]);
      expect(out.publishError).toBe('schema_mismatch: mfa_money');
      expect(sheets.writes).toHaveLength(0);
    });
  });

  it('a header mismatch fails with schema_mismatch and writes nothing', async () => {
    const s = await store(suggestion(1));
    sheets.headers.set('spending', ['Date', 'Desc', 'Category', 'Method', 'Price', 'Period']);
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publish_failed');
    expect(out.publishError).toBe('schema_mismatch: spending');
    expect(sheets.writes).toHaveLength(0);
  });
});

describe('no double append (resume)', () => {
  it('a write that landed but whose response was lost: retry finds the row and does not write again', async () => {
    const s = await store(suggestion(1));
    sheets.afterWrite = () => new GoogleApiError('sheets', 'writeRow', undefined, 'ETIMEDOUT', { tabKey: 'spending' });
    const failed = await service().approve(s.id, 0, USER);
    expect(failed.status).toBe('publish_failed');
    expect(failed.opStatus).toEqual([{ index: 0, state: 'writing', rowNumber: 5, error: 'sheets_error' }]);
    expect(sheets.count('spending')).toBe(4);

    sheets.afterWrite = undefined;
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.status).toBe('published');
    expect(out.opStatus).toEqual([{ index: 0, state: 'done', rowNumber: 5 }]);
    expect(sheets.writes).toHaveLength(1);
    expect(sheets.count('spending')).toBe(4);
    expect(interactions.items.map((i) => i.action)).toEqual(['approve', 'retry']);
  });

  it('found even after someone typed rows below it', async () => {
    const s = await store(suggestion(1));
    sheets.afterWrite = () => new Error('crash');
    const failed = await service().approve(s.id, 0, USER);
    sheets.afterWrite = undefined;
    sheets.type('spending', 6, spendingRow({ description: 'Typed by hand' }));
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 5 });
    expect(sheets.count('spending')).toBe(5);
  });

  it('a write that never happened is written on retry', async () => {
    const s = await store(suggestion(1));
    sheets.beforeWrite = () => new GoogleApiError('sheets', 'writeRow', 503, 'UNAVAILABLE', { tabKey: 'spending' });
    const failed = await service().approve(s.id, 0, USER);
    expect(failed.publishError).toBe('sheets_error: sheets writeRow(spending) failed: HTTP 503 UNAVAILABLE');
    sheets.beforeWrite = undefined;
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.status).toBe('published');
    expect(sheets.count('spending')).toBe(4); // rows 2–4 plus the one append
  });

  it('an identical row just above (a second subway ride the same day) is not taken for its own: it is written', async () => {
    // Another suggestion's identical purchase is at row 5; this one was `writing` row 6 when a 503 hit, nothing landed.
    sheets.type('spending', 5, spendingRow());
    const s = await store(
      suggestion(1, { status: 'publish_failed', opStatus: [{ index: 0, state: 'writing', rowNumber: 6 }] }),
    );
    const out = await service().retry(s.id, 0, USER);
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 6 });
    expect(sheets.row('spending', 6)).toEqual(spendingRow());
    expect(sheets.writes).toHaveLength(1);
  });

  it('retry clears the previous attempt’s error on an op kept in `writing`', async () => {
    const s = await store(
      suggestion(1, {
        status: 'publish_failed',
        opStatus: [{ index: 0, state: 'writing', rowNumber: 5, error: 'sheets_error' }],
      }),
    );
    sheets.beforeWrite = () => undefined;
    let seen: unknown;
    suggestions.beforeUpdate = (next) => {
      seen ??= next.opStatus[0];
      return undefined;
    };
    await service().retry(s.id, 0, USER);
    expect(seen).toEqual({ index: 0, state: 'writing', rowNumber: 5 });
  });

  it('a crash mid-publish leaves `publishing`; retry is refused while the lock is held, then resumes', async () => {
    const s = await store(suggestion(1));
    // Simulate the crash: approve's lock taken, status `publishing`, op marked `writing`, the row written, then
    // nothing more (process died before recording `done` or releasing the lock).
    await lock.acquire(publishLockName(s.id), PUBLISH_LOCK_TTL_MS);
    await suggestions.update(
      { ...s, status: 'publishing', opStatus: [{ index: 0, state: 'writing', rowNumber: 5 }] },
      0,
    );
    sheets.type('spending', 5, spendingRow());

    expect(await codeOf(service().retry(s.id, 1, USER))).toBe('sheet_busy');
    clock.advance(PUBLISH_LOCK_TTL_MS + 1);
    const out = await service().retry(s.id, 1, USER);
    expect(out.status).toBe('published');
    expect(sheets.writes).toHaveLength(0);
    expect(sheets.count('spending')).toBe(4);
  });

  it('a row filled between finding and writing fails with row_not_empty; retry writes the next row', async () => {
    const s = await store(suggestion(1));
    sheets.beforeWrite = (tab, row) => {
      sheets.beforeWrite = undefined;
      sheets.type(tab, row, spendingRow({ description: 'Typed meanwhile' }));
      return undefined;
    };
    const failed = await service().approve(s.id, 0, USER);
    expect(failed.publishError).toBe('row_not_empty: spending row 5');
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 6 });
  });
});

describe('adjust (safe adjust)', () => {
  const rowRef: RowRef = { rowNumber: 3, expected: { date: '2026-11-14', description: 'Dinner', priceCents: 7289 } };
  const reimbursement = (n: number, over: Partial<Suggestion> = {}) =>
    suggestion(n, {
      kind: 'reimbursement',
      operations: [{ type: 'adjust', tabKey: 'spending', rowRef, deltaCents: -3645 }],
      parsedEvent: undefined,
      ...over,
    });

  beforeEach(() => {
    sheets.type('spending', 3, spendingRow({ date: '2026-11-14', description: 'Dinner', priceCents: 7289 }));
  });

  it('row unchanged → new price in column E', async () => {
    const s = await store(reimbursement(1));
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('published');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 3644 });
    expect(sheets.writes).toEqual([{ tabKey: 'spending', rowNumber: 3, kind: 'cell' }]);
  });

  it('row moved → the one matching row elsewhere is adjusted', async () => {
    sheets.type('spending', 3, spendingRow({ description: 'Something else' }));
    sheets.type('spending', 4, spendingRow({ date: '2026-11-14', description: 'Dinner', priceCents: 7289 }));
    const s = await store(reimbursement(1));
    const out = await service().approve(s.id, 0, USER);
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 4 });
    expect(sheets.row('spending', 4)).toMatchObject({ priceCents: 3644 });
    expect(sheets.row('spending', 3)).toMatchObject({ description: 'Something else' });
  });

  it('row moved and no match, or two matches → row_moved, nothing written', async () => {
    sheets.type('spending', 3, spendingRow({ description: 'Something else' }));
    const s = await store(reimbursement(1));
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publish_failed');
    expect(out.publishError).toBe('row_moved');
    expect(out.opStatus).toEqual([{ index: 0, state: 'failed', error: 'row_moved' }]);

    const twin = spendingRow({ date: '2026-11-14', description: 'Dinner', priceCents: 7289 });
    sheets.type('spending', 2, twin);
    sheets.type('spending', 4, twin);
    const s2 = await store(reimbursement(2));
    expect((await service().approve(s2.id, 0, USER)).publishError).toBe('row_moved');
    expect(sheets.writes).toHaveLength(0);
  });

  it('a price written but its response lost is not subtracted twice on retry', async () => {
    const s = await store(reimbursement(1));
    sheets.afterWrite = () => new Error('crash');
    const failed = await service().approve(s.id, 0, USER);
    expect(failed.opStatus[0]?.state).toBe('writing');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 3644 });
    sheets.afterWrite = undefined;
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.status).toBe('published');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 3644 });
    expect(sheets.writes).toHaveLength(1);
  });

  it('a row already showing the adjusted price before anything was written is a different row → row_moved', async () => {
    sheets.type('spending', 3, spendingRow({ date: '2026-11-14', description: 'Dinner', priceCents: 3644 }));
    const s = await store(reimbursement(1));
    expect((await service().approve(s.id, 0, USER)).publishError).toBe('row_moved');
  });

  it('adjust + append (self↔partner): both written in order; a retry after the append failed skips the adjust', async () => {
    const append = appendOp(
      { date: '2026-11-14', description: 'Dinner', method: 'Venmo', priceCents: 3645 },
      'partner_spending',
    );
    const s = await store(
      reimbursement(1, { operations: [{ type: 'adjust', tabKey: 'spending', rowRef, deltaCents: -3645 }, append] }),
    );
    sheets.beforeWrite = (tab) => (tab === 'partner_spending' ? new Error('boom') : undefined);
    const failed = await service().approve(s.id, 0, USER);
    expect(failed.opStatus).toEqual([
      { index: 0, state: 'done', rowNumber: 3 },
      { index: 1, state: 'writing', rowNumber: 2, error: 'internal' },
    ]);
    sheets.beforeWrite = undefined;
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.status).toBe('published');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 3644 });
    expect(sheets.row('partner_spending', 2)).toMatchObject({ description: 'Dinner', priceCents: 3645 });
    expect(sheets.writes.filter((w) => w.tabKey === 'spending')).toHaveLength(1);
    // Reimbursements don't write merchant memory.
    expect(memory.entries.size).toBe(0);
  });
});

describe('adjust: interrupted writes', () => {
  const rowRef: RowRef = { rowNumber: 3, expected: { date: '2026-11-14', description: 'Dinner', priceCents: 6000 } };
  const adjust: Operation = { type: 'adjust', tabKey: 'spending', rowRef, deltaCents: -2000 };
  const reimb = (n: number, over: Partial<Suggestion> = {}) =>
    suggestion(n, { kind: 'reimbursement', operations: [adjust], parsedEvent: undefined, ...over });

  beforeEach(() => {
    sheets.type('spending', 3, spendingRow({ date: '2026-11-14', description: 'Dinner', priceCents: 6000 }));
  });

  it('two friends each pay $20 of a $60 dinner: B is refused while A stopped mid-write, so neither is lost', async () => {
    const a = await store(reimb(1));
    sheets.beforeWrite = () => new GoogleApiError('sheets', 'writeCell', 503, 'UNAVAILABLE', { tabKey: 'spending' });
    const failedA = await service().approve(a.id, 0, USER);
    expect(failedA.opStatus[0]?.state).toBe('writing');
    sheets.beforeWrite = undefined;

    const b = await store(reimb(2));
    expect(await codeOf(service().approve(b.id, 0, USER))).toBe('invalid_state');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 6000 });

    expect((await service().retry(a.id, failedA.version, USER)).status).toBe('published');
    expect(sheets.row('spending', 3)).toMatchObject({ priceCents: 4000 });
    // B's snapshot (6000) no longer matches: row_moved, re-pick (snapshot 4000), then it publishes → 2000.
    expect((await service().approve(b.id, 0, USER)).publishError).toBe('row_moved');
  });

  it('the in-flight check also matches by snapshot (A followed a moved row), not only by row number', async () => {
    await store(reimb(1, { status: 'publish_failed', opStatus: [{ index: 0, state: 'writing', rowNumber: 4 }] }));
    const otherRow: RowRef = { ...rowRef, rowNumber: 7 };
    const b = await store(reimb(2, { operations: [{ ...adjust, rowRef: otherRow }] }));
    expect(await codeOf(service().approve(b.id, 0, USER))).toBe('invalid_state');
  });

  it('a write that landed, then the row was moved: found at its new place by the adjusted price, not subtracted again', async () => {
    const s = await store(reimb(1));
    sheets.afterWrite = () => new Error('crash');
    const failed = await service().approve(s.id, 0, USER);
    sheets.afterWrite = undefined;
    // Someone sorts the tab: the dinner (now 4000) moves to row 4.
    const moved = sheets.row('spending', 3);
    sheets.type('spending', 3, sheets.row('spending', 4));
    sheets.type('spending', 4, moved);
    const out = await service().retry(s.id, failed.version, USER);
    expect(out.status).toBe('published');
    expect(out.opStatus[0]).toEqual({ index: 0, state: 'done', rowNumber: 4 });
    expect(sheets.row('spending', 4)).toMatchObject({ priceCents: 4000 });
    expect(sheets.writes).toHaveLength(1);
  });
});

describe('publish keeps going or stops cleanly', () => {
  it('sync linking a second Venmo copy mid-publish doesn’t stop it; the new source email is kept', async () => {
    const s = await store(suggestion(1));
    let linked = false;
    sheets.beforeWrite = () => {
      if (!linked) {
        linked = true;
        const cur = suggestions.items.get(s.id);
        if (cur) suggestions.items.set(s.id, { ...cur, sourceMessageIds: ['m1', 'm2'], version: cur.version + 1 });
      }
      return undefined;
    };
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('published');
    expect(out.sourceMessageIds).toEqual(['m1', 'm2']);
    expect(sheets.writes).toHaveLength(1);
  });

  it('a concurrent change that only looks harmless is not re-applied once our lease is gone', async () => {
    const s = await store(suggestion(1));
    sheets.beforeWrite = () => {
      const cur = suggestions.items.get(s.id);
      if (cur) suggestions.items.set(s.id, { ...cur, version: cur.version + 1 });
      lock.loseOnRenew = true;
      return undefined;
    };
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publishing');
    expect(logger.lines.some((l) => l.fields?.code === 'lease_lost')).toBe(true);
  });

  it('another retry took over (the op state changed under it): stops without writing more', async () => {
    const s = await store(suggestion(1));
    sheets.beforeWrite = () => {
      const cur = suggestions.items.get(s.id);
      if (cur)
        suggestions.items.set(s.id, {
          ...cur,
          opStatus: [{ index: 0, state: 'done', rowNumber: 5 }],
          version: cur.version + 1,
        });
      return undefined;
    };
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publishing');
    expect(logger.lines.some((l) => l.fields?.code === 'lease_lost')).toBe(true);
  });

  it('a lease that can’t be renewed stops the publish before the next operation', async () => {
    const s = await store(suggestion(1));
    lock.loseOnRenew = true;
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publishing');
    expect(sheets.writes).toHaveLength(0);
  });

  it('if recording the failure fails too, the suggestion stays `publishing` for retry (logged)', async () => {
    const s = await store(suggestion(1));
    sheets.beforeWrite = () => {
      suggestions.beforeUpdate = (next) => (next.status === 'publish_failed' ? new Error('db down') : undefined);
      return new Error('boom');
    };
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('publishing');
    expect(logger.lines.some((l) => l.event === 'publish.failure_not_recorded')).toBe(true);
  });
});

describe('retry', () => {
  it('refuses pending and published suggestions, and a stale version', async () => {
    await store(suggestion(1));
    expect(await codeOf(service().retry(sid(1), 0, USER))).toBe('invalid_state');
    const s = await store(suggestion(2, { status: 'publish_failed', version: 4 }));
    expect(await codeOf(service().retry(s.id, 3, USER))).toBe('version_conflict');
  });
});

describe('trash after publish', () => {
  beforeEach(() => {
    mail.resolveAction = 'trash';
  });

  it('trashes the source email once every linked suggestion is resolved', async () => {
    const s = await store(suggestion(1));
    await service().approve(s.id, 0, USER);
    expect(mail.trashed).toEqual(['m1']);
    expect((await emails.get('m1'))?.resolved).toEqual({ at: T0, action: 'trash' });
  });

  it('keeps an email linked to a still-pending suggestion (two events from one message)', async () => {
    const a = suggestion(1, { sourceMessageIds: ['m1'] });
    const b = suggestion(2, { sourceMessageIds: ['m1'] });
    await suggestions.create(a);
    await suggestions.create(b);
    await emails.create(email('m1', { suggestionIds: [a.id, b.id] }));
    await service().approve(a.id, 0, USER);
    expect(mail.trashed).toEqual([]);
    await service().approve(b.id, 0, USER);
    expect(mail.trashed).toEqual(['m1']);
  });

  it('a linked Venmo copy: both source emails are trashed', async () => {
    const s = suggestion(1, { sourceMessageIds: ['m1', 'm2'] });
    await store(s);
    await service().approve(s.id, 0, USER);
    expect(mail.trashed).toEqual(['m1', 'm2']);
  });

  it('a missing source email is skipped, and the publish still succeeds', async () => {
    const s = await store(suggestion(1), false);
    const out = await service().approve(s.id, 0, USER);
    expect(out.status).toBe('published');
    expect(mail.trashed).toEqual([]);
    expect(logger.lines.some((l) => l.fields?.reason === 'email_not_stored')).toBe(true);
  });

  it('a Gmail failure is logged and does not fail the publish', async () => {
    const s = await store(suggestion(1));
    mail.fail.resolve = () => new GoogleApiError('gmail', 'trash', 500, 'INTERNAL');
    expect((await service().approve(s.id, 0, USER)).status).toBe('published');
    expect(logger.lines.some((l) => l.event === 'email.resolve_failed')).toBe(true);
  });
});

describe('logs', () => {
  it('carry IDs and codes only, never row content', async () => {
    const s = await store(suggestion(1, { operations: [appendOp({ description: 'Secret Shop' })] }));
    await service().approve(s.id, 0, USER);
    expect(JSON.stringify(logger.lines)).not.toMatch(/Secret Shop|Corner Deli|you@example/);
  });
});
