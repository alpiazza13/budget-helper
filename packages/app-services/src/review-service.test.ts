import type { Operation, ParsedEvent, SourceEmail, Suggestion } from '@budget-helper/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { emailBlobKeys } from './blob-keys.js';
import { GROCERY_STORES_TTL_MS } from './grocery-stores.js';
import { ReviewService, SYNC_COOLDOWN_MS } from './review-service.js';
import { ServiceError } from './service-error.js';
import { manualSuggestionIdFor } from './suggestion-id.js';
import { VOCAB_TTL_MS } from './tab-lists.js';
import { USER, appendOp, email, sid, spendingRow, suggestion, T0 } from './testing/builders.js';
import {
  CapturingLogger,
  FakeBlobs,
  FakeClock,
  FakeEmails,
  FakeInteractions,
  FakeMail,
  FakeMeta,
  FakeRulesRepo,
  FakeSheetBook,
  FakeSuggestions,
  FakeSyncTrigger,
  TEST_MFA_OWES_HEADERS,
  testIds,
} from './testing/fakes.js';

let clock: FakeClock;
let suggestions: FakeSuggestions;
let emails: FakeEmails;
let interactions: FakeInteractions;
let rules: FakeRulesRepo;
let meta: FakeMeta;
let blobs: FakeBlobs;
let sheets: FakeSheetBook;
let mail: FakeMail;
let trigger: FakeSyncTrigger;
let logger: CapturingLogger;

const service = () =>
  new ReviewService(
    {
      suggestions,
      emails,
      interactions,
      rules,
      meta,
      blobs,
      sheets,
      mail,
      syncTrigger: trigger,
      clock,
      logger,
      newId: testIds('01JRVW'),
    },
    {
      partnerNames: ['Partner Name'],
      cardRoutes: {
        'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' },
        'bofa:*': { tab: 'partner_spending', method: 'Credit Card' },
      },
      gmailAccount: 'inbox@example.com',
      partnerReviewLabel: 'Ask Partner Name',
      partnerTabLabel: 'Partner Name spending',
    },
  );

beforeEach(() => {
  clock = new FakeClock(Date.parse(T0));
  suggestions = new FakeSuggestions();
  emails = new FakeEmails();
  interactions = new FakeInteractions();
  rules = new FakeRulesRepo();
  meta = new FakeMeta();
  blobs = new FakeBlobs();
  sheets = new FakeSheetBook();
  mail = new FakeMail();
  trigger = new FakeSyncTrigger();
  logger = new CapturingLogger();
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof ServiceError ? e.code : String(e);
  }
};

const venmo: ParsedEvent = {
  type: 'venmo_payment',
  direction: 'received',
  counterpartyName: 'Partner Name',
  amountCents: 3645,
  note: 'pizza dinner',
  date: '2026-11-20',
  envelope: { kind: 'forwarded', by: 'you@example.com' },
};

/** Partner paid the owner back: adjust the owner's row and append the partner's provisional row. */
const reimbursement = (n: number): Suggestion => {
  const operations: Operation[] = [
    { type: 'adjust', tabKey: 'spending', deltaCents: -3645 },
    appendOp(
      { description: 'pizza dinner', category: 'Uncategorized', method: 'Venmo', priceCents: 3645 },
      'partner_spending',
    ),
  ];
  return suggestion(n, { kind: 'reimbursement', operations, aiOperations: operations, parsedEvent: venmo });
};

describe('edit', () => {
  it('replaces the operations of a pending suggestion and records before/after', async () => {
    await suggestions.create(suggestion(1));
    const ops = [appendOp({ description: 'Lunch' })];
    const out = await service().edit(sid(1), 0, ops, USER);
    expect(out.operations).toEqual(ops);
    expect(out.version).toBe(1);
    expect(interactions.items[0]).toMatchObject({ action: 'edit', userEmail: USER.email });
  });

  it('a stale version → version_conflict; a rejected suggestion → invalid_state', async () => {
    await suggestions.create(suggestion(1));
    await service().edit(sid(1), 0, [appendOp({ description: 'A' })], USER);
    expect(await codeOf(service().edit(sid(1), 0, [appendOp({ description: 'B' })], USER))).toBe('version_conflict');
    expect((await suggestions.get(sid(1)))?.operations[0]).toMatchObject({ row: { description: 'A' } });
    await suggestions.create(suggestion(2, { status: 'rejected' }));
    expect(await codeOf(service().edit(sid(2), 0, [], USER))).toBe('invalid_state');
  });

  it('a concurrent write between read and update → version_conflict', async () => {
    await suggestions.create(suggestion(1));
    suggestions.beforeUpdate = () => {
      suggestions.beforeUpdate = undefined;
      suggestions.setStatus(sid(1), 'pending'); // someone else's edit bumps the version
      return undefined;
    };
    expect(await codeOf(service().edit(sid(1), 0, [appendOp()], USER))).toBe('version_conflict');
  });
});

describe('reject', () => {
  it('rejects with a note and trashes the email once everything is resolved', async () => {
    mail.resolveAction = 'trash';
    await suggestions.create(suggestion(1));
    await emails.create(email('m1', { suggestionIds: [sid(1)] }));
    const out = await service().reject(sid(1), 0, USER, 'did it by hand');
    expect(out.status).toBe('rejected');
    expect(interactions.items[0]).toMatchObject({ action: 'reject', note: 'did it by hand' });
    expect(mail.trashed).toEqual(['m1']);
  });

  it('only pending and publish_failed can be rejected; a stale version is refused', async () => {
    await suggestions.create(suggestion(1, { status: 'published' }));
    expect(await codeOf(service().reject(sid(1), 0, USER))).toBe('invalid_state');
    await suggestions.create(suggestion(2, { status: 'publish_failed' }));
    expect((await service().reject(sid(2), 0, USER)).status).toBe('rejected');
    await suggestions.create(suggestion(3));
    expect(await codeOf(service().reject(sid(3), 1, USER))).toBe('version_conflict');
  });

  it('a missing source email does not fail the reject', async () => {
    await suggestions.create(suggestion(1));
    expect((await service().reject(sid(1), 0, USER)).status).toBe('rejected');
  });
});

describe('ask partner', () => {
  const flagged = async () => (await service().listSuggestions('pending', {}, { askPartner: true })).items;
  const PARTNER = { ...USER, email: 'partner@example.com' };

  it('flags a pending suggestion with a question, records it, and lists it under the filter only', async () => {
    await suggestions.create(suggestion(1));
    await suggestions.create(suggestion(2));
    const out = await service().askPartner(sid(1), 0, USER, 'What was this?');
    expect(out.askPartner).toEqual({ at: T0, by: USER.email, question: 'What was this?' });
    expect(out.status).toBe('pending');
    expect(out.version).toBe(1);
    expect(interactions.items[0]).toMatchObject({
      action: 'ask_partner',
      userEmail: USER.email,
      note: 'What was this?',
    });
    expect((await flagged()).map((s) => s.id)).toEqual([sid(1)]);
    expect((await service().listSuggestions('pending', {})).items).toHaveLength(2);
  });

  it('a question is optional; flagging again replaces it', async () => {
    await suggestions.create(suggestion(1));
    const first = await service().askPartner(sid(1), 0, USER);
    expect(first.askPartner).toEqual({ at: T0, by: USER.email });
    expect(interactions.items[0]?.note).toBeUndefined();
    const again = await service().askPartner(sid(1), 1, USER, 'Which dinner?');
    expect(again.askPartner?.question).toBe('Which dinner?');
  });

  it('refuses a stale version, a suggestion that isn’t pending, and an unknown one', async () => {
    await suggestions.create(suggestion(1));
    await service().askPartner(sid(1), 0, USER);
    expect(await codeOf(service().askPartner(sid(1), 0, USER))).toBe('version_conflict');
    for (const status of ['rejected', 'published', 'publishing', 'publish_failed'] as const) {
      await suggestions.create(suggestion(10, { status }));
      expect(await codeOf(service().askPartner(sid(10), 0, USER))).toBe('invalid_state');
      suggestions.items.delete(sid(10));
    }
    expect(await codeOf(service().askPartner(sid(99), 0, USER))).toBe('not_found');
  });

  it('edit and pick-row keep the flag', async () => {
    sheets.type('spending', 3, spendingRow({ date: '2026-11-14', description: 'Pizza dinner', priceCents: 7289 }));
    await suggestions.create(reimbursement(1));
    await service().askPartner(sid(1), 0, USER, 'Which dinner?');
    const picked = await service().pickRow(sid(1), 1, 0, 3, PARTNER);
    expect(picked.askPartner?.question).toBe('Which dinner?');
    const edited = await service().edit(sid(1), 2, picked.operations, PARTNER);
    expect(edited.askPartner?.question).toBe('Which dinner?');
  });

  it('hand back clears the flag with an optional reply; the suggestion stays pending', async () => {
    await suggestions.create(suggestion(1));
    await service().askPartner(sid(1), 0, USER, 'What was this?');
    const out = await service().answerPartner(sid(1), 1, PARTNER, 'Coffee with a friend');
    expect(out.askPartner).toBeUndefined();
    expect(out.status).toBe('pending');
    expect((await suggestions.get(sid(1)))?.askPartner).toBeUndefined();
    expect(interactions.items[1]).toMatchObject({
      action: 'answer_partner',
      userEmail: PARTNER.email,
      note: 'Coffee with a friend',
    });
    expect(await flagged()).toEqual([]);
  });

  it('hand back refuses a suggestion that isn’t flagged or isn’t pending, and a stale version', async () => {
    await suggestions.create(suggestion(1));
    expect(await codeOf(service().answerPartner(sid(1), 0, PARTNER))).toBe('invalid_state');
    await service().askPartner(sid(1), 0, USER);
    expect(await codeOf(service().answerPartner(sid(1), 0, PARTNER))).toBe('version_conflict');
    await suggestions.create(suggestion(2, { status: 'rejected', askPartner: { at: T0, by: USER.email } }));
    expect(await codeOf(service().answerPartner(sid(2), 0, PARTNER))).toBe('invalid_state');
  });

  it('reject keeps the flag on the stored suggestion (D2) but it leaves the pending list', async () => {
    await suggestions.create(suggestion(1));
    await service().askPartner(sid(1), 0, USER);
    const out = await service().reject(sid(1), 1, PARTNER);
    expect(out.askPartner).toEqual({ at: T0, by: USER.email });
    expect(await flagged()).toEqual([]);
  });
});

describe('candidates and pick-row', () => {
  beforeEach(() => {
    sheets.type('spending', 2, spendingRow({ date: '2026-11-19', description: 'Groceries', priceCents: 5000 }));
    sheets.type(
      'spending',
      3,
      spendingRow({ date: '2026-11-14', description: 'Pizza dinner', priceCents: 7289, period: 'Nov' }),
    );
    sheets.type('spending', 4, spendingRow({ date: '2026-09-01', description: 'Old pizza', priceCents: 7289 }));
  });

  it('ranks the tab’s rows for each adjust: the split pizza dinner first, out-of-window rows left out', async () => {
    await suggestions.create(reimbursement(1));
    const [first, ...rest] = await service().candidates(sid(1));
    expect(rest).toEqual([]);
    expect(first?.opIndex).toBe(0);
    expect(first?.tabKey).toBe('spending');
    expect(first?.candidates.map((c) => c.rowNumber)).toEqual([3, 2]);
  });

  it('pick-row snapshots the sheet row and copies it into the partner’s provisional append', async () => {
    await suggestions.create(reimbursement(1));
    const out = await service().pickRow(sid(1), 0, 0, 3, USER);
    expect(out.operations[0]).toEqual({
      type: 'adjust',
      tabKey: 'spending',
      deltaCents: -3645,
      rowRef: { rowNumber: 3, expected: { date: '2026-11-14', description: 'Pizza dinner', priceCents: 7289 } },
    });
    expect(out.operations[1]).toMatchObject({
      tabKey: 'partner_spending',
      row: {
        date: '2026-11-14',
        description: 'Pizza dinner',
        category: 'Food',
        method: 'Venmo',
        priceCents: 3645,
        period: 'Nov',
      },
    });
    expect(interactions.items[0]).toMatchObject({ action: 'edit', note: 'picked row 3 for operation 0' });
  });

  it('an edit can’t set an adjust’s row: the picked one is kept (D2)', async () => {
    await suggestions.create(reimbursement(1));
    const picked = await service().pickRow(sid(1), 0, 0, 3, USER);
    const forged = {
      ...picked.operations[0],
      rowRef: { rowNumber: 2, expected: { date: '2026-11-19', description: 'Groceries', priceCents: 5000 } },
    } as Operation;
    const out = await service().edit(sid(1), 1, [forged, picked.operations[1] as Operation], USER);
    expect(out.operations[0]).toEqual(picked.operations[0]);
  });

  it('pick-row refuses a done adjust, and a row cheaper than the reimbursement', async () => {
    await suggestions.create({
      ...reimbursement(1),
      status: 'publish_failed',
      opStatus: [{ index: 0, state: 'done', rowNumber: 3 }],
    });
    expect(await codeOf(service().pickRow(sid(1), 0, 0, 3, USER))).toBe('validation_failed');
    sheets.type('spending', 5, spendingRow({ date: '2026-11-18', description: 'Coffee', priceCents: 400 }));
    await suggestions.create(reimbursement(2));
    const e = await service()
      .pickRow(sid(2), 0, 0, 5, USER)
      .catch((err: unknown) => err);
    expect((e as ServiceError).details).toEqual({ code: 'adjust_below_zero' });
  });

  it('candidates: an adjust without a Venmo event gets an empty list', async () => {
    await suggestions.create({ ...reimbursement(1), parsedEvent: undefined });
    expect(await service().candidates(sid(1))).toEqual([{ opIndex: 0, tabKey: 'spending', candidates: [] }]);
  });

  it('pick-row refuses an empty row, a non-adjust and a stale version', async () => {
    await suggestions.create(reimbursement(1));
    expect(await codeOf(service().pickRow(sid(1), 0, 0, 40, USER))).toBe('validation_failed');
    expect(await codeOf(service().pickRow(sid(1), 0, 1, 3, USER))).toBe('validation_failed');
    expect(await codeOf(service().pickRow(sid(1), 5, 0, 3, USER))).toBe('version_conflict');
  });

  it('after row_moved (publish_failed) a new row can be picked; operations already done are kept', async () => {
    const s = reimbursement(1);
    await suggestions.create({
      ...s,
      status: 'publish_failed',
      opStatus: [
        { index: 0, state: 'failed', error: 'row_moved' },
        { index: 1, state: 'done', rowNumber: 9 },
      ],
    });
    const out = await service().pickRow(sid(1), 0, 0, 3, USER);
    expect(out.operations[0]).toMatchObject({ rowRef: { rowNumber: 3 } });
    expect(out.operations[1]).toEqual(s.operations[1]);
  });

  it('refuses to re-pick an adjust that stopped mid-write (retry it instead), and keeps a `writing` append as is', async () => {
    const s = reimbursement(1);
    await suggestions.create({
      ...s,
      status: 'publish_failed',
      opStatus: [{ index: 0, state: 'writing', rowNumber: 3 }],
    });
    expect(await codeOf(service().pickRow(sid(1), 0, 0, 3, USER))).toBe('validation_failed');

    await suggestions.create({
      ...reimbursement(2),
      status: 'publish_failed',
      opStatus: [
        { index: 0, state: 'failed', error: 'row_moved' },
        { index: 1, state: 'writing', rowNumber: 7 },
      ],
    });
    const out = await service().pickRow(sid(2), 0, 0, 3, USER);
    expect(out.operations[1]).toEqual(reimbursement(2).operations[1]);
  });
});

describe('emails', () => {
  it('raw parts come from the blob store; a part that isn’t stored is not_found', async () => {
    const keys = emailBlobKeys('m1');
    await emails.create(email('m1', { blobKeyText: keys.text, disposition: 'unparsed' }));
    await blobs.put(keys.text, 'hello');
    // app-services has no DOM/Node types (no TextDecoder): compare the bytes.
    expect(Array.from(await service().rawEmail('m1', 'text'))).toEqual([104, 101, 108, 108, 111]); // "hello"
    expect(await codeOf(service().rawEmail('m1', 'html'))).toBe('not_found');
    expect(await codeOf(service().rawEmail('nope', 'text'))).toBe('not_found');
  });

  it('refuses a stored blob key that isn’t the email’s own', async () => {
    await emails.create(email('m1', { blobKeyText: 'emails/other/body.txt' }));
    await blobs.put('emails/other/body.txt', 'x');
    expect(await codeOf(service().rawEmail('m1', 'text'))).toBe('not_found');
  });

  it('dismiss: none → logged as would-resolve, marked dismissed by the user', async () => {
    await emails.create(email('m1', { disposition: 'unparsed' }));
    const out = await service().dismiss('m1', 0, USER);
    expect(out).toMatchObject({ dismissedAt: T0, dismissedBy: USER.email, version: 1 });
    expect(out.resolved).toBeUndefined();
    expect(logger.lines.some((l) => l.event === 'email.would_resolve')).toBe(true);
  });

  it.each(['none', 'label', 'trash'] as const)(
    'dismiss (%s): the same email reaches resolve, and what ran is stored',
    async (mode) => {
      mail.resolveAction = mode;
      await emails.create(email('m1', { disposition: 'unparsed' }));
      const out = await service().dismiss('m1', 0, USER);
      expect(mail.resolveCalls).toEqual(['m1']);
      expect(out.resolved).toEqual(mode === 'none' ? undefined : { at: T0, action: mode });
      expect(out).toMatchObject({ dismissedAt: T0, dismissedBy: USER.email });
      expect(logger.lines).toContainEqual({
        level: 'info',
        event: 'email.dismissed',
        fields: { messageId: 'm1', resolved: mode },
      });
    },
  );

  it('dismiss: an email already labeled (e.g. a retry after version_conflict) is not trashed after a switch', async () => {
    mail.resolveAction = 'trash';
    const labeled = { at: '2026-11-19T10:00:00.000Z', action: 'label' as const };
    await emails.create(email('m1', { disposition: 'ignored', resolved: labeled }));
    const out = await service().dismiss('m1', 0, USER);
    expect(mail.resolveCalls).toEqual([]);
    expect(out.resolved).toEqual(labeled);
    expect(out.dismissedAt).toBe(T0);
  });

  it('dismiss: a message gone from Gmail is still dismissed, with nothing stored', async () => {
    mail.resolveAction = 'label';
    await emails.create(email('m1', { disposition: 'unparsed' }));
    mail.gone.add('m1');
    const out = await service().dismiss('m1', 0, USER);
    expect(out.resolved).toBeUndefined();
    expect(out.dismissedAt).toBe(T0);
    expect(logger.lines.some((l) => l.event === 'email.resolve_skipped')).toBe(true);
  });

  it('dismiss: trash → trashed; suggested emails, a second dismiss and stale versions are refused', async () => {
    mail.resolveAction = 'trash';
    await emails.create(email('m1', { disposition: 'ignored' }));
    expect((await service().dismiss('m1', 0, USER)).resolved).toEqual({ at: T0, action: 'trash' });
    expect(mail.trashed).toEqual(['m1']);
    expect(await codeOf(service().dismiss('m1', 1, USER))).toBe('invalid_state');
    await emails.create(email('m2'));
    expect(await codeOf(service().dismiss('m2', 0, USER))).toBe('invalid_state');
    await emails.create(email('m3', { disposition: 'unparsed' }));
    expect(await codeOf(service().dismiss('m3', 2, USER))).toBe('version_conflict');
  });

  it.each(['none', 'label', 'trash'] as const)(
    'dismiss (%s): an unreadable placeholder is resolved like any other email (best effort) and leaves the list',
    async (mode) => {
      mail.resolveAction = mode;
      const gaveUp = {
        at: T0,
        firstFailedAt: '2026-11-19T10:00:00.000Z',
        runs: 3,
        step: 'fetch' as const,
        code: 'GoogleApiError: HTTP 500',
      };
      const placeholder = email('m1', { disposition: 'unreadable', from: '', subject: '', gaveUp });
      Reflect.deleteProperty(placeholder, 'threadId'); // never fetched
      await emails.create(placeholder);
      expect((await service().listEmails('unreadable', {}, { dismissed: false })).items).toHaveLength(1);
      // The message may well be gone from Gmail (that's often why it couldn't be read): still dismissed.
      if (mode === 'label') mail.gone.add('m1');
      const out = await service().dismiss('m1', 0, USER);
      expect(mail.resolveCalls).toEqual(['m1']);
      expect(out).toMatchObject({ dismissedAt: T0, dismissedBy: USER.email, gaveUp });
      expect(out.resolved).toEqual(mode === 'trash' ? { at: T0, action: 'trash' } : undefined);
      expect((await service().listEmails('unreadable', {}, { dismissed: false })).items).toEqual([]);
      expect((await service().listEmails('unreadable', {}, { dismissed: true })).items).toHaveLength(1);
    },
  );

  it('view: an email with its suggestions; a suggestion with missing source emails lists them', async () => {
    await suggestions.create(suggestion(1, { sourceMessageIds: ['m1', 'gone'] }));
    await emails.create(email('m1', { suggestionIds: [sid(1)] }));
    expect((await service().viewEmail('m1')).suggestions.map((s) => s.id)).toEqual([sid(1)]);
    const view = await service().viewSuggestion(sid(1));
    expect(view.emails.map((e) => e.messageId)).toEqual(['m1']);
    expect(view.missingMessageIds).toEqual(['gone']);
  });
});

describe('add to budget (addFromEmail)', () => {
  const internalDate = Date.parse('2026-11-29T02:30:00Z'); // still Nov 28 in New York
  const manualId = () => manualSuggestionIdFor('m1', internalDate);

  async function waitingEmail(over: Partial<SourceEmail> = {}) {
    const keys = emailBlobKeys('m1');
    await emails.create(
      email('m1', {
        disposition: 'unparsed',
        subject: 'Fwd: You received $45.00',
        internalDate,
        blobKeyText: keys.text,
        ...over,
      }),
    );
    await blobs.put(keys.text, 'Pal Person sent you $45.00. Ref 123456.');
  }

  it.each(['unparsed', 'ignored'] as const)(
    'a %s email becomes a pending manual suggestion, prefilled by code, and leaves Needs attention',
    async (disposition) => {
      await waitingEmail({ disposition, parserId: disposition === 'ignored' ? 'venmo' : undefined });
      await rules.createVersion({ text: 'rules', createdBy: USER.email, createdAt: T0 });
      const s = await service().addFromEmail('m1', 0, USER);
      expect(s).toMatchObject({
        id: manualId(),
        kind: 'manual',
        status: 'pending',
        version: 0,
        sourceMessageIds: ['m1'],
        operations: [],
        aiOperations: [],
        draft: { date: '2026-11-28', priceCents: 4500 },
        warnings: [],
        modelId: 'manual',
        rulesVersion: 1,
      });
      expect(suggestions.items.get(s.id)).toEqual(s);
      const stored = emails.items.get('m1');
      expect(stored).toMatchObject({ disposition: 'suggested', suggestionIds: [s.id], version: 1 });
      expect(stored?.dismissedAt).toBeUndefined();
      expect((await service().listEmails(disposition, {}, { dismissed: false })).items).toEqual([]);
      const log = await interactions.listForSuggestion(s.id);
      expect(log.map((i) => [i.action, i.userEmail])).toEqual([['create', USER.email]]);
      expect(mail.resolveCalls).toEqual([]); // nothing happens in Gmail until it is approved or rejected
    },
  );

  it('prefills only the date when there is no text part, or several amounts', async () => {
    await emails.create(email('m1', { disposition: 'unparsed', subject: 'Note', internalDate }));
    expect((await service().addFromEmail('m1', 0, USER)).draft).toEqual({ date: '2026-11-28' });
    const keys = emailBlobKeys('m2');
    await emails.create(
      email('m2', { disposition: 'unparsed', subject: '$1.00', internalDate, blobKeyText: keys.text }),
    );
    await blobs.put(keys.text, 'and $2.00');
    expect((await service().addFromEmail('m2', 0, USER)).draft).toEqual({ date: '2026-11-28' });
  });

  it('a blob read failure only loses the prefill', async () => {
    await waitingEmail();
    blobs.failGet = new Error('disk');
    const s = await service().addFromEmail('m1', 0, USER);
    expect(s.draft).toEqual({ date: '2026-11-28', priceCents: 4500 }); // from the subject alone
    expect(logger.lines.some((l) => l.event === 'email.prefill_unavailable')).toBe(true);
  });

  it('refuses a dismissed, suggested or unreadable email and a stale version', async () => {
    await waitingEmail({ dismissedAt: T0 });
    expect(await codeOf(service().addFromEmail('m1', 0, USER))).toBe('invalid_state');
    await emails.create(email('m2', { suggestionIds: [sid(1)] }));
    expect(await codeOf(service().addFromEmail('m2', 0, USER))).toBe('invalid_state');
    await emails.create(email('m3', { disposition: 'unreadable', subject: '', from: '' }));
    expect(await codeOf(service().addFromEmail('m3', 0, USER))).toBe('invalid_state');
    await emails.create(email('m4', { disposition: 'unparsed' }));
    expect(await codeOf(service().addFromEmail('m4', 3, USER))).toBe('version_conflict');
    expect(await codeOf(service().addFromEmail('nope', 0, USER))).toBe('not_found');
    expect(suggestions.items.size).toBe(0);
  });

  it('a double click makes one suggestion, links the email once and answers both the same', async () => {
    await waitingEmail();
    const [a, b] = await Promise.all([service().addFromEmail('m1', 0, USER), service().addFromEmail('m1', 0, USER)]);
    expect(a.id).toBe(b.id);
    expect(suggestions.items.size).toBe(1);
    expect(emails.items.get('m1')).toMatchObject({ suggestionIds: [a.id], version: 1 });
    expect((await interactions.listForSuggestion(a.id)).filter((i) => i.action === 'create')).toHaveLength(1);
    // A third click after both finished (old version from the browser): the same answer, nothing new.
    expect((await service().addFromEmail('m1', 0, USER)).id).toBe(a.id);
    expect(emails.items.get('m1')?.version).toBe(1);
  });

  it('a crash between the two writes: the suggestion is pending, the email still waits; adding again links them', async () => {
    await waitingEmail();
    emails.beforeUpdate = () => new Error('crash');
    expect(await codeOf(service().addFromEmail('m1', 0, USER))).toBe('Error: crash');
    expect(suggestions.items.get(manualId())?.status).toBe('pending');
    expect(emails.items.get('m1')?.disposition).toBe('unparsed');
    expect((await service().listEmails('unparsed', {}, { dismissed: false })).items).toHaveLength(1);
    emails.beforeUpdate = undefined;
    const s = await service().addFromEmail('m1', 0, USER);
    expect(s.id).toBe(manualId());
    expect(suggestions.items.size).toBe(1);
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'suggested', suggestionIds: [s.id] });
    expect(await interactions.listForSuggestion(s.id)).toHaveLength(1);
  });

  it('a crash leftover approved or rejected from the inbox: adding again links it and resolves the email', async () => {
    mail.resolveAction = 'label';
    await waitingEmail();
    emails.beforeUpdate = () => new Error('crash');
    await codeOf(service().addFromEmail('m1', 0, USER));
    emails.beforeUpdate = undefined;
    // The leftover was rejected from the inbox; the email wasn't linked, so it wasn't resolved.
    const left = suggestions.items.get(manualId());
    if (!left) throw new Error('no leftover');
    await service().reject(left.id, left.version, USER);
    expect(mail.resolveCalls).toEqual([]);
    const s = await service().addFromEmail('m1', 0, USER);
    expect(s.status).toBe('rejected');
    expect(mail.resolveCalls).toEqual(['m1']);
    expect(emails.items.get('m1')).toMatchObject({
      disposition: 'suggested',
      resolved: { at: T0, action: 'label' },
    });
  });

  it('Dismiss lands between the two writes: the new suggestion is rejected and the add refused', async () => {
    await waitingEmail();
    emails.beforeUpdate = (next) => {
      const cur = emails.items.get(next.messageId);
      if (cur && cur.dismissedAt === undefined) {
        emails.items.set(next.messageId, {
          ...cur,
          dismissedAt: T0,
          dismissedBy: USER.email,
          version: cur.version + 1,
        });
      }
      return undefined;
    };
    expect(await codeOf(service().addFromEmail('m1', 0, USER))).toBe('invalid_state');
    const s = suggestions.items.get(manualId());
    expect(s?.status).toBe('rejected');
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'unparsed', dismissedAt: T0 });
    const log = await interactions.listForSuggestion(manualId());
    expect(log.map((i) => i.action)).toEqual(['create', 'reject']);
    expect(mail.resolveCalls).toEqual([]);
    // Nothing is left pending in the inbox.
    expect((await service().listSuggestions('pending', {})).items).toEqual([]);
  });

  it('a leftover approved from the inbox while the add runs: the email is still resolved (status re-read after the link)', async () => {
    mail.resolveAction = 'label';
    await waitingEmail();
    emails.beforeUpdate = () => new Error('crash');
    await codeOf(service().addFromEmail('m1', 0, USER)); // leftover L, pending
    // The add reads L as pending; before its link lands, another tab's approve publishes L. That publish skipped the
    // email (still `unparsed`), so only the add can resolve it now.
    emails.beforeUpdate = () => {
      const l = suggestions.items.get(manualId());
      if (l?.status === 'pending') suggestions.items.set(l.id, { ...l, status: 'published', version: l.version + 1 });
      return undefined;
    };
    const s = await service().addFromEmail('m1', 0, USER);
    expect(s.status).toBe('published');
    expect(mail.resolveCalls).toEqual(['m1']);
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'suggested', resolved: { at: T0, action: 'label' } });
  });

  it('Dismiss resolves in Gmail, then the add links the email before Dismiss’s update: still one suggestion to review', async () => {
    mail.resolveAction = 'label';
    await waitingEmail();
    // Dismiss acts in Gmail before its versioned update; the add lands in between.
    const resolve = mail.resolve.bind(mail);
    let added: Suggestion | undefined;
    mail.resolve = async (id) => {
      const out = await resolve(id);
      if (added === undefined) added = await service().addFromEmail('m1', 0, USER);
      return out;
    };
    expect(await codeOf(service().dismiss('m1', 0, USER))).toBe('version_conflict');
    // Labeled in Gmail, but the app still shows it: a pending suggestion; a retried Dismiss is refused.
    expect(mail.resolveCalls).toEqual(['m1']);
    const stored = emails.items.get('m1');
    expect(stored).toMatchObject({ disposition: 'suggested', suggestionIds: [manualId()] });
    expect(stored?.dismissedAt).toBeUndefined();
    expect(stored?.resolved).toBeUndefined();
    expect(added?.status).toBe('pending');
    expect(await codeOf(service().dismiss('m1', 1, USER))).toBe('invalid_state');
    // Rejecting (or approving) it later resolves it again, which labeling or trashing tolerates, and records it.
    mail.resolve = resolve;
    if (added) await service().reject(added.id, added.version, USER);
    expect(mail.resolveCalls).toEqual(['m1', 'm1']);
    expect(emails.items.get('m1')?.resolved).toEqual({ at: T0, action: 'label' });
  });

  it('Dismiss first: the add is refused before anything is created', async () => {
    await waitingEmail();
    await service().dismiss('m1', 0, USER);
    expect(await codeOf(service().addFromEmail('m1', 1, USER))).toBe('invalid_state');
    expect(suggestions.items.size).toBe(0);
  });

  it('Dismiss after the add is refused (the email has a suggestion), and Gmail is not touched', async () => {
    mail.resolveAction = 'trash';
    await waitingEmail();
    await service().addFromEmail('m1', 0, USER);
    expect(await codeOf(service().dismiss('m1', 1, USER))).toBe('invalid_state');
    expect(mail.resolveCalls).toEqual([]);
  });

  it('another change to the email between the writes is a version_conflict; adding again with the fresh version links it', async () => {
    await waitingEmail();
    emails.beforeUpdate = (next) => {
      const cur = emails.items.get(next.messageId);
      if (cur?.version === 0) emails.items.set(next.messageId, { ...cur, version: 1 });
      return undefined;
    };
    expect(await codeOf(service().addFromEmail('m1', 0, USER))).toBe('version_conflict');
    expect(suggestions.items.get(manualId())?.status).toBe('pending');
    emails.beforeUpdate = undefined;
    expect((await service().addFromEmail('m1', 1, USER)).id).toBe(manualId());
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'suggested', version: 2 });
  });

  it('approving it publishes the row and resolves the email by the usual rule', async () => {
    mail.resolveAction = 'label';
    await waitingEmail();
    const s = await service().addFromEmail('m1', 0, USER);
    // Reject resolves it the same way (approve goes through PublishService, tested there and in the API tests).
    await service().reject(s.id, s.version, USER);
    expect(mail.resolveCalls).toEqual(['m1']);
    expect(emails.items.get('m1')?.resolved).toEqual({ at: T0, action: 'label' });
  });
});

describe('sync now', () => {
  beforeEach(() => {
    meta.cursor = { historyId: '5' };
  });

  it('starts a run and records the request', async () => {
    const runId = await service().requestSync();
    expect(trigger.started).toEqual([runId]);
    expect(meta.syncRequest).toEqual({ requestedAt: T0, runId });
  });

  it('is refused within 5 minutes of the last request or run start, with the seconds to wait', async () => {
    await service().requestSync();
    clock.advance(60_000);
    const e = await service()
      .requestSync()
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ServiceError);
    expect((e as ServiceError).code).toBe('rate_limited');
    expect((e as ServiceError).details).toEqual({ retryAfterSeconds: 240 });

    clock.advance(SYNC_COOLDOWN_MS);
    meta.cursor = { historyId: '5', lastRunAt: new Date(clock.ms - 120_000).toISOString() };
    expect(await codeOf(service().requestSync())).toBe('rate_limited');
    clock.advance(180_000);
    expect(await codeOf(service().requestSync())).toBe('resolved');
    expect(trigger.started).toHaveLength(2);
  });

  it('losing the race for the request record → rate_limited; a trigger that fails is logged and rethrown', async () => {
    meta.syncRequest = { requestedAt: new Date(clock.ms + 1000).toISOString(), runId: '01JRVW0000000000000000000Z' };
    meta.getSyncRequest = () => Promise.resolve(undefined); // the check saw nothing; the conditional write loses
    expect(await codeOf(service().requestSync())).toBe('rate_limited');

    const fresh = new FakeMeta();
    fresh.cursor = { historyId: '5' };
    meta = fresh;
    trigger.fail = new TypeError('boom');
    expect(await codeOf(service().requestSync())).toBe('TypeError: boom');
    expect(logger.lines.at(-1)).toMatchObject({ event: 'sync.trigger_failed', fields: { error: 'TypeError' } });
  });

  it('refused before sync:init', async () => {
    meta.cursor = undefined;
    expect(await codeOf(service().requestSync())).toBe('invalid_state');
    expect(trigger.started).toEqual([]);
  });

  it('status: cursor fields, last request, pending count and the resolve action', async () => {
    await suggestions.create(suggestion(1));
    await suggestions.create(suggestion(2, { status: 'published' }));
    meta.cursor = { historyId: '5', lastRunAt: T0, lastSuccessAt: T0, lastError: 'GoogleApiError: x' };
    mail.resolveAction = 'label';
    expect(await service().syncStatus()).toEqual({
      initialized: true,
      lastRunAt: T0,
      lastSuccessAt: T0,
      lastError: 'GoogleApiError: x',
      pendingCount: 1,
      resolveAction: 'label',
      gmailAccount: 'inbox@example.com',
      partnerReviewLabel: 'Ask Partner Name',
      partnerTabLabel: 'Partner Name spending',
      mfaOwesHeaders: [...TEST_MFA_OWES_HEADERS],
    });
  });

  it('status: the last AI issue, when the cursor has one (item 7 before Stage 8)', async () => {
    const lastAiIssue = { at: T0, kind: 'failed' as const, code: 'http_401', failures: 2, skipped: 0 };
    meta.cursor = { historyId: '5', lastRunAt: T0, lastSuccessAt: T0, lastAiIssue };
    expect(await service().syncStatus()).toMatchObject({ lastAiIssue });
  });
});

describe('tabs and rules', () => {
  it('tab metadata: headers, categories (cached 6 h) and methods per tab', async () => {
    sheets.type('spending', 2, spendingRow({ category: 'Food' }));
    const tabs = await service().tabs();
    expect(tabs.map((t) => t.tabKey)).toEqual(['spending', 'partner_spending', 'calcio', 'mfa_money']);
    expect(tabs[0]).toMatchObject({ categories: ['Food'], methods: ['Autograph Card', 'Venmo'] });
    expect(tabs[1]).toMatchObject({ methods: ['Credit Card', 'Venmo'] });
    expect(tabs[2]).toMatchObject({ categories: [], methods: [], dateFormat: 'M/D/YY' });
    // The MFA tab's owes headers come from config (ADR-0032); it has no lists.
    expect(tabs[3]).toEqual({
      tabKey: 'mfa_money',
      headers: ['Item', 'Date', 'Price', 'Who Paid', ...TEST_MFA_OWES_HEADERS, 'notes'],
      dateFormat: 'M/D/YYYY',
      categories: [],
      methods: [],
      locations: [],
      groceryStores: [],
      periods: [],
    });
    // A sheet failure afterwards still serves the cached vocabulary.
    sheets.failReads = new Error('down');
    expect((await service().tabs())[0]?.categories).toEqual(['Food']);
  });

  it("tab metadata: the sheet's dropdowns, in their order, replace the recent rows and CARD_ROUTES", async () => {
    sheets.type('spending', 2, spendingRow({ category: 'Food' }));
    sheets.dropdowns.set('spending', { category: ['Groceries', 'Dining Out'], method: ['Cash', 'Venmo'] });
    sheets.dropdowns.set('partner_spending', { method: ['Card B'] });
    const tabs = await service().tabs();
    expect(tabs[0]).toMatchObject({ categories: ['Groceries', 'Dining Out'], methods: ['Cash', 'Venmo'] });
    // Per column: no Category dropdown on the partner tab → its recent rows (none), the Method dropdown still used.
    expect(tabs[1]).toMatchObject({ categories: [], methods: ['Card B'] });

    // Cached for 6 h, then read again.
    sheets.dropdowns.set('spending', { category: ['Groceries'], method: ['Cash'] });
    expect((await service().tabs())[0]?.categories).toEqual(['Groceries', 'Dining Out']);
    clock.advance(VOCAB_TTL_MS + 1);
    expect((await service().tabs())[0]).toMatchObject({ categories: ['Groceries'], methods: ['Cash'] });
  });

  it('tab metadata: Period values are scoped to each spending tab', async () => {
    sheets.type('spending', 2, spendingRow({ date: '2026-11-18', period: 'November' }));
    sheets.type('spending', 3, spendingRow({ date: '2026-11-20', period: '2026' }));
    sheets.type('partner_spending', 2, spendingRow({ date: '2026-11-19', period: 'October' }));

    const tabs = await service().tabs();

    expect(tabs.map((t) => t.periods)).toEqual([['2026', 'November'], ['October'], [], []]);
  });

  it('tab metadata: the grocery store list on both spending tabs only, cached 15 min (issue #43)', async () => {
    sheets.groceryStores = { ok: true, stores: ['corner grocer', "market & co's"] };
    const tabs = await service().tabs();
    expect(tabs.map((t) => t.groceryStores)).toEqual([
      ['corner grocer', "market & co's"],
      ['corner grocer', "market & co's"],
      [],
      [],
    ]);
    sheets.groceryStores = { ok: true, stores: ['corner grocer', 'new market'] };
    clock.advance(GROCERY_STORES_TTL_MS - 1);
    expect((await service().tabs())[0]?.groceryStores).toEqual(['corner grocer', "market & co's"]);
    clock.advance(2);
    expect((await service().tabs())[0]?.groceryStores).toEqual(['corner grocer', 'new market']);
    // A failed read afterwards keeps the stale list.
    clock.advance(GROCERY_STORES_TTL_MS + 1);
    sheets.failReads = new Error('down');
    expect((await service().tabs())[0]?.groceryStores).toEqual(['corner grocer', 'new market']);
  });

  it('tab metadata: no grocery store list when the tab is off or its header is wrong', async () => {
    expect((await service().tabs())[0]?.groceryStores).toEqual([]);
    sheets.groceryStores = { ok: false, reason: 'header_mismatch' };
    expect((await service().tabs())[0]?.groceryStores).toEqual([]);
    expect(logger.lines.some((l) => l.event === 'meta.grocery_stores.unavailable')).toBe(true);
  });

  it("calcio's Location list: the past year's venues, most recently used first, cached 6 h (Stage 5c)", async () => {
    const calcio = (date: string, location: string) => ({
      date,
      durationMinutes: 45,
      location,
      priceCents: 0,
      notes: '',
    });
    sheets.type('calcio', 2, calcio('2025-10-01', 'Too Old'));
    sheets.type('calcio', 3, calcio('2026-10-01', 'Field A'));
    sheets.type('calcio', 4, calcio('2026-11-10', 'Field B'));
    sheets.type('calcio', 5, calcio('2026-11-12', 'Field A'));
    const tabs = await service().tabs();
    expect(tabs[2]?.locations).toEqual(['Field A', 'Field B']);
    expect(tabs[0]?.locations).toEqual([]);
    // Cached: a sheet failure still serves it.
    sheets.failReads = new Error('down');
    expect((await service().tabs())[2]?.locations).toEqual(['Field A', 'Field B']);
  });

  it('tab metadata with nothing readable or cached: no categories, the CARD_ROUTES methods', async () => {
    sheets.failReads = new Error('down');
    const tabs = await service().tabs();
    expect(tabs[0]).toMatchObject({ categories: [], methods: ['Autograph Card', 'Venmo'] });
    expect(meta.vocab.size).toBe(0);
  });

  it('rules: a new version becomes the active one, created by the user', async () => {
    expect(await service().activeRules()).toBeUndefined();
    await service().putRules('v1', USER);
    const v2 = await service().putRules('v2', USER);
    expect(v2).toMatchObject({ version: 2, createdBy: USER.email, active: true });
    expect((await service().activeRules())?.text).toBe('v2');
  });
});
