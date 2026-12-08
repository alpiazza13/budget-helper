import type { DecodedMessage, Suggestion } from '@budget-helper/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoogleApiError, WrongMailboxError } from './ports/google.js';
import { AlreadyExistsError } from './ports/persistence.js';
import {
  AI_CAP_WARNING,
  GIVE_UP_AFTER_MS,
  MAX_MESSAGE_RUNS,
  REIMBURSEMENT_SCAN_LIMIT,
  SHEET_LOOKBACK_ROWS,
  SYNC_LOCK,
  SYNC_LOCK_TTL_MS,
  SyncFloodError,
  SyncLockLostError,
  SyncService,
  nextAiIssue,
  suggesterErrorCode,
  type SyncSettings,
  type SyncSummary,
} from './sync-service.js';
import { SuggesterError } from './ports/suggester.js';
import { VOCAB_TTL_MS } from './tab-lists.js';
import {
  CapturingLogger,
  FakeBlobs,
  FakeClock,
  FakeEmails,
  FakeLock,
  FakeMail,
  FakeMemory,
  FakeMeta,
  FakeRules,
  FakeSheets,
  FakeSuggestions,
  StubSuggester,
} from './testing/fakes.js';

// Synthetic values only (CLAUDE.md rule 1).
const SELF = 'you@example.com';
const calcioSubject = /^\s*calcio update\s*$/i;
const settings: SyncSettings = {
  parser: { selfEmails: [SELF], calcioSubject },
  build: {
    cardRoutes: {
      'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' },
      'bofa:*': { tab: 'partner_spending', method: 'Credit Card' },
    },
    identity: {
      selfEmails: [SELF],
      selfNames: ['First Last'],
      partnerNames: ['Partner Name'],
      venmoDirectOwner: 'partner',
    },
  },
};

/** 2026-11-20 15:00 New York. */
const NOON_NY = Date.UTC(2026, 10, 20, 20);
const hours = (h: number) => h * 3_600_000;

// ---------- Synthetic messages ----------

const wf = (id: string, amount = '$23.50', date = '11/20/2026'): DecodedMessage => ({
  id,
  internalDate: NOON_NY,
  from: 'Wells Fargo <alerts@notify.wellsfargo.com>',
  subject: 'You made a purchase over $1.00',
  text: [
    `You made a purchase of ${amount}`,
    'with credit card ...1111',
    'Merchant: CORNER DELI in New York, NY, USA',
    `Date: ${date}`,
  ].join('\n\n'),
});

/** The owner's forward of a Venmo notification (owner's account). */
const venmoFwd = (id: string, subject: string, originalDate: string): DecodedMessage => ({
  id,
  internalDate: NOON_NY + hours(24),
  from: `First Last <${SELF}>`,
  subject: `Fwd: ${subject}`,
  text: [
    '---------- Forwarded message ---------',
    'From: Venmo <venmo@venmo.com>',
    `Date: ${originalDate}`,
    `Subject: ${subject}`,
    '',
    subject,
  ].join('\n'),
});

/** A direct (auto-forwarded) Venmo notification from the partner's account. */
const venmoDirect = (id: string, subject: string, internalDate: number): DecodedMessage => ({
  id,
  internalDate,
  from: 'Venmo <venmo@venmo.com>',
  to: 'someone@example.com',
  subject,
  text: subject,
});

// ---------- Harness ----------

let clock: FakeClock;
let mail: FakeMail;
let emails: FakeEmails;
let suggestions: FakeSuggestions;
let meta: FakeMeta;
let lock: FakeLock;
let blobs: FakeBlobs;
let sheets: FakeSheets;
let suggester: StubSuggester;
let logger: CapturingLogger;
let rules: FakeRules;
let memory: FakeMemory;

function service(over: Partial<SyncSettings> = {}) {
  return new SyncService(
    {
      mail,
      sheets,
      emails,
      suggestions,
      meta,
      rules,
      memory,
      lock,
      blobs,
      suggester,
      clock,
      logger,
    },
    { ...settings, ...over },
  );
}

function listing(messages: DecodedMessage[], nextHistoryId = '20', labels?: string[]) {
  for (const m of messages) mail.add(m, labels);
  mail.listing = { ids: messages.map((m) => m.id), nextHistoryId };
}

const all = () => [...suggestions.items.values()];

/** A friend's Venmo payback of `amountCents` on `date`, already published (its adjust written). */
const publishedReimbursement = (date: string, amountCents: number): Suggestion => ({
  id: '01JF0000000000000000000099',
  kind: 'reimbursement',
  status: 'published',
  version: 3,
  sourceMessageIds: ['older'],
  aiOperations: [],
  operations: [{ type: 'adjust', tabKey: 'spending', deltaCents: -amountCents }],
  opStatus: [{ index: 0, state: 'done' }],
  warnings: [],
  confidence: 1,
  rulesVersion: 0,
  modelId: 'stub',
  parsedEvent: {
    type: 'venmo_payment',
    direction: 'received',
    counterpartyName: 'Pal Person',
    amountCents,
    note: 'dinner',
    date,
    envelope: { kind: 'direct', to: [] },
  },
  createdAt: `${date}T18:00:00.000Z`,
  updatedAt: `${date}T18:00:00.000Z`,
  publishedAt: `${date}T18:00:00.000Z`,
});

beforeEach(() => {
  clock = new FakeClock(NOON_NY + hours(48));
  mail = new FakeMail();
  emails = new FakeEmails();
  suggestions = new FakeSuggestions();
  meta = new FakeMeta();
  meta.cursor = { historyId: '10', lastSuccessAt: new Date(NOON_NY).toISOString() };
  lock = new FakeLock(clock);
  blobs = new FakeBlobs();
  sheets = new FakeSheets();
  suggester = new StubSuggester();
  logger = new CapturingLogger();
  rules = new FakeRules();
  memory = new FakeMemory();
});

describe('SyncService.run', () => {
  it('stores every email (suggestions where a parser matches, unparsed otherwise) and advances the cursor', async () => {
    listing([
      wf('m1'),
      venmoDirect('m2', 'Pal Person requests $5.00', NOON_NY),
      { id: 'm3', internalDate: NOON_NY, from: 'news@shop.example.com', subject: 'Sale!' },
      { id: 'm4', internalDate: NOON_NY, from: 'alerts@notify.wellsfargo.com', subject: 'Your statement is ready' },
      { id: 'm5', internalDate: NOON_NY, from: SELF, subject: 'whole foods', text: 'paid 15 dollars for groceries' },
    ]);
    const summary = await service().run();

    expect(summary).toMatchObject({
      outcome: 'completed',
      listed: 5,
      stored: 5,
      suggested: 1,
      ignored: 1,
      unparsed: 3,
      suggestionsCreated: 1,
      cursorAdvanced: true,
    });
    const [s] = all();
    expect(s).toMatchObject({
      kind: 'purchase',
      status: 'pending',
      version: 0,
      sourceMessageIds: ['m1'],
      modelId: 'stub',
      rulesVersion: 0,
      opStatus: [{ index: 0, state: 'todo' }],
      operations: [
        {
          type: 'append',
          tabKey: 'spending',
          row: { date: '2026-11-20', method: 'Autograph Card', priceCents: 2350, description: 'CORNER DELI' },
        },
      ],
    });
    expect(s?.aiOperations).toEqual(s?.operations);
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'suggested', suggestionIds: [s?.id], version: 0 });
    expect(emails.items.get('m2')).toMatchObject({ disposition: 'ignored', parserId: 'venmo', suggestionIds: [] });
    // A known sender whose email no parser matches: stored for "Needs attention", no parser id.
    expect(emails.items.get('m4')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
    expect(emails.items.get('m4')?.parserId).toBeUndefined();
    // Not from a known sender, and the owner's free-text note: stored for "Needs attention" (ADR-0018).
    expect(emails.items.get('m3')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
    expect(emails.items.get('m5')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
    expect([...blobs.items.keys()]).toContain('emails/m1/body.txt');
    const headers = blobs.items.get('emails/m1/headers.json');
    expect(typeof headers === 'string' && JSON.parse(headers)).toMatchObject({ threadId: 't-m1' });
    expect(meta.cursor).toEqual({
      historyId: '20',
      lastRunAt: clock.now().toISOString(),
      lastSuccessAt: clock.now().toISOString(),
    });
    expect(lock.held.has(SYNC_LOCK)).toBe(false);
  });

  it('is idempotent: a re-run over the same messages creates nothing', async () => {
    listing([wf('m1'), venmoFwd('m2', 'You paid Pal Person $8.00', 'Thu, Nov 20, 2026 at 9:00 PM')]);
    await service().run();
    const before = all();
    const again = await service().run();
    expect(again).toMatchObject({ alreadyStored: 2, stored: 0, suggestionsCreated: 0 });
    expect(all()).toEqual(before);
  });

  it('puts both copies of a self↔partner transfer on one suggestion, even across midnight in one run', async () => {
    // The owner paid the partner $25 at 23:50 on Nov 20 (forward header date); the partner's copy was received at
    // 00:10 on Nov 21, New York time. The dedupe index lags, so the run must remember what it created.
    suggestions.indexLag = true;
    listing([
      venmoFwd('fwd', 'You paid Partner Name $25.00', 'Thu, Nov 20, 2026 at 11:50 PM'),
      venmoDirect('dir', 'First Last paid you $25.00', Date.UTC(2026, 10, 21, 5, 10)),
    ]);
    const summary = await service().run();

    expect(summary).toMatchObject({ stored: 2, suggestionsCreated: 1, linked: 1 });
    const [s] = all();
    expect(s).toMatchObject({
      kind: 'reimbursement',
      dedupeKey: 'venmo:self:partner:2500:2026-11-20',
      sourceMessageIds: ['fwd', 'dir'],
      version: 1,
    });
    expect(emails.items.get('dir')?.suggestionIds).toEqual([s?.id]);
    // The linked copy cost no suggester call.
    expect(suggester.purchaseCalls).toHaveLength(1);
  });

  it.each(['none', 'label', 'trash'] as const)(
    'links a copy arriving in a later run, even to a published suggestion, and resolves it (%s)',
    async (mode) => {
      mail.resolveAction = mode;
      listing([venmoFwd('fwd', 'Partner Name paid you $40.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
      await service().run();
      const [first] = all();
      suggestions.setStatus(first?.id ?? '', 'published');

      listing([venmoDirect('dir', 'You paid First Last $40.00', NOON_NY + hours(5))], '30');
      const summary = await service().run();
      // The same message reaches `resolve` in every mode; only what happens to it differs.
      expect(mail.resolveCalls).toEqual(['dir']);
      expect(summary).toMatchObject({
        linked: 1,
        suggestionsCreated: 0,
        wouldResolve: mode === 'none' ? 1 : 0,
        resolved: mode === 'none' ? 0 : 1,
      });
      if (mode === 'none') {
        expect(logger.lines).toContainEqual({
          level: 'info',
          event: 'sync.would_resolve',
          fields: { messageId: 'dir' },
        });
        expect(emails.items.get('dir')?.resolved).toBeUndefined();
      } else {
        expect(mail.resolved).toEqual([{ id: 'dir', action: mode }]);
        expect(emails.items.get('dir')?.resolved).toMatchObject({ action: mode });
      }
    },
  );

  it.each(['none', 'label', 'trash'] as const)(
    'never resolves a copy linked to a suggestion still pending (%s)',
    async (mode) => {
      mail.resolveAction = mode;
      listing([venmoFwd('fwd', 'Partner Name paid you $40.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
      await service().run();
      listing([venmoDirect('dir', 'You paid First Last $40.00', NOON_NY + hours(5))], '30');
      expect(await service().run()).toMatchObject({ linked: 1, resolved: 0, wouldResolve: 0 });
      expect(mail.resolveCalls).toEqual([]);
    },
  );

  it('a linked copy gone from Gmail by the time it is resolved: logged, nothing stored, the run carries on', async () => {
    mail.resolveAction = 'label';
    listing([venmoFwd('fwd', 'Partner Name paid you $40.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
    await service().run();
    const [first] = all();
    suggestions.setStatus(first?.id ?? '', 'published');
    listing([venmoDirect('dir', 'You paid First Last $40.00', NOON_NY + hours(5))], '30');
    mail.gone.add('dir');
    expect(await service().run()).toMatchObject({ linked: 1, resolved: 0, wouldResolve: 0, cursorAdvanced: true });
    expect(logger.lines).toContainEqual({
      level: 'warn',
      event: 'sync.resolve_skipped',
      fields: { messageId: 'dir', reason: 'gone_from_gmail' },
    });
    expect(emails.items.get('dir')?.resolved).toBeUndefined();
  });

  it('linking a copy keeps an "Ask partner" flag on the suggestion (item 4)', async () => {
    listing([venmoFwd('fwd', 'Partner Name paid you $40.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
    await service().run();
    const [first] = all();
    const flag = { at: '2026-11-21T12:00:00.000Z', by: 'you@example.com', question: 'Which dinner?' };
    suggestions.items.set(first?.id ?? '', { ...(first as Suggestion), askPartner: flag });
    listing([venmoDirect('dir', 'You paid First Last $40.00', NOON_NY + hours(5))], '30');
    expect(await service().run()).toMatchObject({ linked: 1 });
    expect(all()[0]).toMatchObject({ sourceMessageIds: ['fwd', 'dir'], askPartner: flag });
  });

  it('prefers the exact-date transfer over one a day away', async () => {
    // Two $20 partner→owner transfers on Nov 19 and Nov 20 (owner's copies first); the partner's Nov 20 copy must
    // link to the Nov 20 suggestion, not the older Nov 19 one.
    listing([
      venmoFwd('a1', 'Partner Name paid you $20.00', 'Thu, Nov 19, 2026 at 8:00 PM'),
      venmoFwd('a2', 'Partner Name paid you $20.00', 'Thu, Nov 20, 2026 at 8:00 PM'),
      venmoDirect('p2', 'You paid First Last $20.00', NOON_NY),
    ]);
    await service().run();
    const onA2 = all().find((s) => s.sourceMessageIds.includes('a2'));
    expect(onA2?.sourceMessageIds).toEqual(['a2', 'p2']);
  });

  it('a re-run of an already-linked copy is not counted as a new link', async () => {
    listing([
      venmoFwd('fwd', 'You paid Partner Name $25.00', 'Thu, Nov 20, 2026 at 8:00 PM'),
      venmoDirect('dir', 'First Last paid you $25.00', NOON_NY + hours(1)),
    ]);
    emails.failCreate = (e) => (e.messageId === 'dir' ? new Error('crash after the link') : undefined);
    // The link was written but the email wasn't: counts only happen once a message is stored.
    expect(await service().run()).toMatchObject({ linked: 0, notStored: 1 });
    expect(all()[0]?.sourceMessageIds).toEqual(['fwd', 'dir']);
    emails.failCreate = undefined;
    expect(await service().run()).toMatchObject({ linked: 0, stored: 1, suggestionsCreated: 0 });
    expect(all()[0]?.sourceMessageIds).toEqual(['fwd', 'dir']);
    expect(emails.items.get('dir')?.suggestionIds).toEqual([all()[0]?.id]);
  });

  it('a second same-amount transfer from the same account is separate, and flagged', async () => {
    listing([
      venmoFwd('a', 'You paid Partner Name $20.00', 'Thu, Nov 19, 2026 at 8:00 PM'),
      venmoFwd('b', 'You paid Partner Name $20.00', 'Thu, Nov 20, 2026 at 8:00 PM'),
    ]);
    await service().run();
    const [a, b] = all();
    expect(a?.sourceMessageIds).toEqual(['a']);
    expect(b?.sourceMessageIds).toEqual(['b']);
    expect(b?.warnings.map((w) => w.code)).toContain('possible_duplicate');
  });

  it('flags an append matching a sheet row or a pending suggestion', async () => {
    sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 2350 }]);
    listing([wf('m1'), wf('m2', '$9.99')]);
    await service().run();
    listing([wf('m3', '$9.99')], '21');
    await service().run();
    const byMsg = (id: string) => all().find((s) => s.sourceMessageIds.includes(id));
    expect(byMsg('m1')?.warnings[0]?.message).toMatch(/already in this tab/);
    expect(byMsg('m2')?.warnings).toEqual([]);
    expect(byMsg('m3')?.warnings[0]?.message).toMatch(/pending suggestion/);
    // The sheet is read once per tab per run.
    expect(sheets.reads).toEqual(['spending', 'spending']);
  });

  it('skips the sheet check (not the sync) when the sheet can’t be read', async () => {
    sheets.fail = new GoogleApiError('sheets', 'findNextEmptyRow', 403, 'PERMISSION_DENIED', { tabKey: 'spending' });
    listing([wf('m1')]);
    const summary = await service().run();
    // The other spending tab is read too: its Venmo rows are evidence for the reimbursed-row check (Stage 5c).
    expect(summary).toMatchObject({
      suggestionsCreated: 1,
      duplicateCheckSkipped: ['spending', 'partner_spending'],
      cursorAdvanced: true,
    });
  });

  it('reads only the last rows of a long tab', async () => {
    sheets.rows.set(
      'spending',
      Array.from({ length: 500 }, () => ({ date: '2026-01-01', priceCents: 1 })),
    );
    const read: { fromRow: number; toRow: number }[] = [];
    const readRows = sheets.readRows.bind(sheets);
    sheets.readRows = (tab, range) => {
      read.push(range);
      return readRows(tab, range);
    };
    listing([wf('m1')]);
    await service().run();
    expect(read).toEqual([{ fromRow: 502 - SHEET_LOOKBACK_ROWS, toRow: 501 }]);
  });

  it('does not advance the cursor while a message could not be fetched; the next run picks it up', async () => {
    listing([wf('m1'), wf('m2', '$1.00')]);
    mail.fail.get = (id) => (id === 'm2' ? new GoogleApiError('gmail', 'messages.get', 503, 'UNAVAILABLE') : undefined);
    const first = await service().run();
    expect(first).toMatchObject({ stored: 1, notStored: 1, cursorAdvanced: false });
    expect(meta.cursor).toMatchObject({ historyId: '10', lastError: expect.stringMatching(/1 message/) as unknown });

    mail.fail.get = undefined;
    const second = await service().run();
    expect(second).toMatchObject({ alreadyStored: 1, stored: 1, cursorAdvanced: true });
    expect(meta.cursor?.historyId).toBe('20');
  });

  it(`gives up on a message that fails ${MAX_MESSAGE_RUNS} runs over a day, so it can't freeze the cursor`, async () => {
    const firstFailedAt = clock.now().toISOString();
    listing([wf('good'), wf('poison', '$1.00')]);
    mail.fail.get = (id) =>
      id === 'poison' ? new GoogleApiError('gmail', 'messages.get', 500, 'INCOMPLETE_MESSAGE') : undefined;
    for (let i = 1; i < MAX_MESSAGE_RUNS; i++) {
      expect(await service().run()).toMatchObject({ cursorAdvanced: false, gaveUp: [] });
      expect(meta.cursor?.failing).toEqual([{ messageId: 'poison', runs: i, firstFailedAt }]);
      clock.advance(GIVE_UP_AFTER_MS / 2);
    }
    const last = await service().run();
    expect(last).toMatchObject({ cursorAdvanced: true, gaveUp: ['poison'] });
    expect(meta.cursor).toMatchObject({
      historyId: '20',
      lastError: expect.stringMatching(/gave up.*poison/) as unknown,
    });
    expect(meta.cursor?.failing).toBeUndefined();
    expect(logger.lines.filter((l) => l.event === 'sync.message.gave_up')).toHaveLength(1);
    // Recorded once as an `unreadable` placeholder, so Needs attention shows it (item 3 before Stage 8).
    expect(last.unreadable).toBe(1);
    expect(emails.items.get('poison')).toEqual({
      messageId: 'poison',
      from: '',
      subject: '',
      internalDate: new Date(firstFailedAt).getTime(),
      disposition: 'unreadable',
      suggestionIds: [],
      version: 0,
      gaveUp: {
        at: clock.now().toISOString(),
        firstFailedAt,
        runs: MAX_MESSAGE_RUNS,
        step: 'fetch',
        code: expect.stringMatching(/^GoogleApiError: .*HTTP 500/) as unknown,
      },
      ingestedAt: clock.now().toISOString(),
    });
    // A later listing of the same message (e.g. the expired-history fallback) finds it stored and skips it.
    listing([wf('poison', '$1.00')]);
    expect(await service().run()).toMatchObject({ alreadyStored: 1, unreadable: 0, gaveUp: [] });
  });

  it('records the step that failed: a message whose email can’t be stored is given up on as step store', async () => {
    const giveUpReady = () => {
      for (let i = 1; i < MAX_MESSAGE_RUNS; i++) clock.advance(GIVE_UP_AFTER_MS / 2);
    };
    listing([wf('stuck')]);
    // The email itself never stores; the placeholder (no content) does.
    emails.failCreate = (e) => (e.disposition === 'unreadable' ? undefined : new Error('ValidationException'));
    for (let i = 1; i < MAX_MESSAGE_RUNS; i++) await service().run();
    giveUpReady();
    const last = await service().run();
    expect(last).toMatchObject({ cursorAdvanced: true, gaveUp: ['stuck'], unreadable: 1 });
    expect(emails.items.get('stuck')?.gaveUp).toMatchObject({ step: 'store', code: 'Error' });
  });

  it('keeps holding the cursor when the placeholder can’t be written, and records it on the next run', async () => {
    const firstFailedAt = clock.now().toISOString();
    listing([wf('poison')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 500, 'INCOMPLETE_MESSAGE');
    for (let i = 1; i < MAX_MESSAGE_RUNS; i++) {
      await service().run();
      clock.advance(GIVE_UP_AFTER_MS / 2);
    }
    emails.failCreate = () => new Error('ProvisionedThroughputExceeded');
    const held = await service().run();
    // Not given up on (it would be lost from the app): still holding, counted on.
    expect(held).toMatchObject({ cursorAdvanced: false, gaveUp: [], unreadable: 0 });
    expect(meta.cursor?.historyId).toBe('10');
    expect(meta.cursor?.failing).toEqual([{ messageId: 'poison', runs: MAX_MESSAGE_RUNS, firstFailedAt }]);
    expect(logger.lines.filter((l) => l.event === 'sync.message.gave_up_not_recorded')).toHaveLength(1);
    expect(logger.lines.some((l) => l.event === 'sync.message.gave_up')).toBe(false);

    emails.failCreate = undefined;
    const next = await service().run();
    expect(next).toMatchObject({ cursorAdvanced: true, gaveUp: ['poison'], unreadable: 1 });
    expect(emails.items.get('poison')?.gaveUp?.runs).toBe(MAX_MESSAGE_RUNS + 1);
  });

  it('treats an existing record of the message as recorded (never overwritten, never added twice)', async () => {
    listing([wf('poison')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 500, 'INCOMPLETE_MESSAGE');
    for (let i = 1; i < MAX_MESSAGE_RUNS; i++) {
      await service().run();
      clock.advance(GIVE_UP_AFTER_MS / 2);
    }
    emails.failCreate = (e) => (e.disposition === 'unreadable' ? new AlreadyExistsError('SourceEmail') : undefined);
    expect(await service().run()).toMatchObject({ cursorAdvanced: true, gaveUp: ['poison'], unreadable: 0 });
    expect(emails.items.has('poison')).toBe(false);
  });

  it('does not give up on mail during an outage: many quick failed runs only delay it', async () => {
    listing([wf('a'), wf('b', '$1.00')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 503, 'UNAVAILABLE');
    for (let i = 0; i < MAX_MESSAGE_RUNS + 3; i++) {
      expect(await service().run()).toMatchObject({ cursorAdvanced: false, gaveUp: [] });
      clock.advance(15 * 60_000);
    }
    expect(meta.cursor?.historyId).toBe('10');
    mail.fail.get = undefined;
    expect(await service().run()).toMatchObject({ stored: 2, cursorAdvanced: true });
  });

  it('keeps a given-up message on the list (logged once) while another one still holds the cursor', async () => {
    const old = new Date(clock.ms - GIVE_UP_AFTER_MS).toISOString();
    meta.cursor = {
      historyId: '10',
      failing: [{ messageId: 'poison', runs: MAX_MESSAGE_RUNS, firstFailedAt: old, gaveUp: true }],
    };
    listing([wf('poison'), wf('flaky', '$1.00')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 503, 'UNAVAILABLE');
    const summary = await service().run();
    expect(summary).toMatchObject({ cursorAdvanced: false, gaveUp: [] });
    expect((await meta.getSyncCursor())?.failing).toEqual([
      { messageId: 'poison', runs: MAX_MESSAGE_RUNS + 1, firstFailedAt: old, gaveUp: true },
      { messageId: 'flaky', runs: 1, firstFailedAt: clock.now().toISOString() },
    ]);
    expect(logger.lines.some((l) => l.event === 'sync.message.gave_up')).toBe(false);
    // Given up on before placeholders existed: recorded now, so it isn't missing from the app.
    expect(summary.unreadable).toBe(1);
    expect(emails.items.get('poison')).toMatchObject({ disposition: 'unreadable', internalDate: Date.parse(old) });
    expect(emails.items.has('flaky')).toBe(false);
  });

  it('a given-up message whose placeholder can’t be written still doesn’t hold the cursor', async () => {
    const old = new Date(clock.ms - GIVE_UP_AFTER_MS).toISOString();
    meta.cursor = {
      historyId: '10',
      failing: [{ messageId: 'poison', runs: MAX_MESSAGE_RUNS, firstFailedAt: old, gaveUp: true }],
    };
    listing([wf('poison')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 500, 'INCOMPLETE_MESSAGE');
    emails.failCreate = () => new Error('ProvisionedThroughputExceeded');
    expect(await service().run()).toMatchObject({ cursorAdvanced: true, unreadable: 0 });
    expect(logger.lines.some((l) => l.event === 'sync.message.gave_up_not_recorded')).toBe(true);
  });

  it('does not advance the cursor when storing the email fails', async () => {
    emails.failCreate = () => new Error('ProvisionedThroughputExceeded');
    listing([wf('m1')]);
    const summary = await service().run();
    expect(summary).toMatchObject({ notStored: 1, cursorAdvanced: false });
  });

  it('after a crash between the suggestion and the email, the re-run reuses the suggestion (no double adjust)', async () => {
    // "Friend paid you $40": an adjust-only reimbursement with no dedupe key, so nothing else would catch a copy.
    listing([venmoFwd('r', 'Pal Person paid you $40.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
    emails.failCreate = () => new Error('crashed before the email was stored');
    expect(await service().run()).toMatchObject({ notStored: 1, cursorAdvanced: false });
    expect(all()).toHaveLength(1);

    emails.failCreate = undefined;
    const callsBefore = suggester.purchaseCalls.length;
    const again = await service().run();
    expect(again).toMatchObject({ stored: 1, suggestionsCreated: 0, cursorAdvanced: true });
    expect(all()).toHaveLength(1);
    expect(all()[0]?.operations).toEqual([{ type: 'adjust', tabKey: 'spending', deltaCents: -4000 }]);
    expect(emails.items.get('r')?.suggestionIds).toEqual([all()[0]?.id]);
    expect(suggester.purchaseCalls.length).toBe(callsBefore);
  });

  it('after the same crash, a card purchase is reused without a second AI call', async () => {
    listing([wf('p')]);
    emails.failCreate = () => new Error('crashed before the email was stored');
    await service().run();
    expect(suggester.purchaseCalls).toHaveLength(1);
    emails.failCreate = undefined;
    expect(await service().run()).toMatchObject({ stored: 1, suggestionsCreated: 0 });
    expect(all()).toHaveLength(1);
    expect(suggester.purchaseCalls).toHaveLength(1);
  });

  it('retries (does not mark unparsed) a message whose storage read failed during processing', async () => {
    const listByStatus = suggestions.listByStatus.bind(suggestions);
    let throttled = true;
    suggestions.listByStatus = (status) =>
      throttled ? Promise.reject(new Error('ThrottlingException')) : listByStatus(status);
    listing([wf('m1')]);
    const first = await service().run();
    expect(first).toMatchObject({ notStored: 1, stored: 0, processingErrors: 0, cursorAdvanced: false });
    expect(emails.items.has('m1')).toBe(false);

    throttled = false;
    const second = await service().run();
    expect(second).toMatchObject({ suggested: 1, suggestionsCreated: 1, cursorAdvanced: true });
  });

  it('a storage read failure costs no AI call (the reads happen first)', async () => {
    suggestions.listByStatus = () => Promise.reject(new Error('ThrottlingException'));
    listing([wf('m1')]);
    expect(await service().run()).toMatchObject({ notStored: 1 });
    expect(suggester.purchaseCalls).toEqual([]);
  });

  it('keeps an email that can’t be unwrapped, as unparsed', async () => {
    // A non-string body makes unwrapping throw, standing in for a bug in the unwrapper.
    listing([{ ...wf('bank'), text: 42 as unknown as string }]);
    const summary = await service().run();
    expect(summary).toMatchObject({ stored: 1, unparsed: 1, processingErrors: 1, cursorAdvanced: true });
    expect(emails.items.get('bank')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
  });

  it('skips mail the budget inbox sent, but keeps a message it sent to itself', async () => {
    mail.add(wf('sent'), ['SENT']);
    mail.add(wf('to-self', '$2.00'), ['SENT', 'INBOX']);
    mail.listing = { ids: ['sent', 'to-self'], nextHistoryId: '20' };
    expect(await service().run()).toMatchObject({ skipped: 1, stored: 1 });
    expect(emails.items.has('sent')).toBe(false);
    expect(emails.items.has('to-self')).toBe(true);
  });

  it('flags a card alert forwarded by someone other than the owner (its inner From: is just text)', async () => {
    const forwardOf = (id: string, by: string): DecodedMessage => ({
      id,
      internalDate: NOON_NY,
      from: by,
      subject: 'Fwd: You made a purchase over $1.00',
      text: [
        '---------- Forwarded message ---------',
        'From: Wells Fargo <alerts@notify.wellsfargo.com>',
        'Date: Thu, Nov 20, 2026 at 3:00 PM',
        'Subject: You made a purchase over $1.00',
        '',
        wf(id).text ?? '',
      ].join('\n'),
    });
    listing([forwardOf('stranger', 'someone@example.com'), forwardOf('mine', SELF)]);
    await service().run();
    const byMsg = (id: string) => all().find((s) => s.sourceMessageIds.includes(id));
    expect(byMsg('stranger')?.warnings).toContainEqual({
      code: 'needs_review',
      message: 'card alert forwarded by an unknown address: check it is genuine',
    });
    expect(byMsg('mine')?.warnings.map((w) => w.code)).not.toContain('needs_review');
  });

  it('stores the email as unparsed when processing fails after the fetch, and moves on', async () => {
    // A suggester failure degrades (Stage 5b/5c); a bug after it does not: here a row the strict schema refuses.
    suggester.calcioAnswer = { date: '2026-11-20', durationMinutes: 45, teamOrEvent: '', leadIn: '', confidence: 2 };
    listing([{ id: 'm1', internalDate: NOON_NY, from: SELF, subject: 'calcio update', text: '45 minutes' }]);
    const summary = await service().run();
    expect(summary).toMatchObject({ stored: 1, unparsed: 1, processingErrors: 1, cursorAdvanced: true });
    expect(emails.items.get('m1')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
    // Unknown errors are logged by name only: their message could contain content.
    const line = logger.lines.find((l) => l.event === 'sync.message.processing_error');
    expect(line?.fields?.error).toMatch(/^\w+$/);
  });

  it('stops on the wrong mailbox or a revoked token, without advancing the cursor', async () => {
    mail.fail.list = () => new WrongMailboxError();
    await expect(service().run()).rejects.toBeInstanceOf(WrongMailboxError);
    expect(meta.cursor).toMatchObject({
      historyId: '10',
      lastError: expect.stringMatching(/WrongMailboxError/) as unknown,
    });
    expect(lock.held.has(SYNC_LOCK)).toBe(false);

    mail.fail.list = undefined;
    listing([wf('m1')]);
    mail.fail.get = () => new GoogleApiError('gmail', 'messages.get', 400, 'invalid_grant');
    await expect(service().run()).rejects.toThrow(/invalid_grant/);
    expect(meta.cursor?.historyId).toBe('10');
  });

  it('skips messages labelled Trash/Spam/Draft or deleted since listing', async () => {
    listing([wf('m1')], '20', ['TRASH']);
    mail.listing.ids.push('gone');
    const summary = await service().run();
    expect(summary).toMatchObject({ skipped: 2, stored: 0, cursorAdvanced: true });
  });

  it('never trashes an ignored or unparsed email: the owner dismisses it (Stage 7b)', async () => {
    mail.resolveAction = 'trash';
    listing([
      venmoDirect('r', 'Pal Person requests $5.00', NOON_NY),
      { id: 'u', internalDate: NOON_NY, from: 'someone@shop.example', subject: 'Your receipt', text: 'thanks' },
    ]);
    const summary = await service().run();
    expect(summary).toMatchObject({ ignored: 1, unparsed: 1, resolved: 0, wouldResolve: 0 });
    expect(mail.trashed).toEqual([]);
    expect(emails.items.get('r')).toMatchObject({ disposition: 'ignored' });
    expect(emails.items.get('r')?.resolved).toBeUndefined();
    expect(emails.items.get('u')).toMatchObject({ disposition: 'unparsed' });
    expect(emails.items.get('u')?.resolved).toBeUndefined();
  });

  describe('calcio (Stage 5c)', () => {
    // Sent Fri 11/20 3 pm New York; "11/19" is yesterday.
    const log = (id = 'c', text = 'Yesterday 11/19, 45 minutes, elders match,\nwe won 3-1 with Partner Name') => ({
      id,
      internalDate: NOON_NY,
      from: SELF,
      subject: 'calcio update',
      text,
    });
    const answer = {
      date: '2026-11-19',
      durationMinutes: 45,
      teamOrEvent: 'Elders',
      leadIn: 'Yesterday 11/19, 45 minutes,',
      confidence: 0.8,
    };
    const messages = () => all()[0]?.warnings.map((w) => w.message);

    it('the AI reads the redacted log; notes are cut from the original; the venue comes from the tab', async () => {
      sheets.rows.set('calcio', [
        { date: '2026-10-01', priceCents: 0, location: 'Field A', notes: 'elders match, lost' },
        { date: '2026-11-12', priceCents: 0, location: 'Field B', notes: 'elders, won' },
        { date: '2026-11-13', priceCents: 0, location: 'Field C', notes: 'rangers' },
      ]);
      suggester.calcioAnswer = answer;
      listing([log()]);
      const summary = await service().run();
      const [call] = suggester.calcioCalls;
      expect(call?.input.text).toBe('Yesterday 11/19, 45 minutes, elders match,\nwe won 3-1 with [partner]');
      expect(call?.context.venues).toEqual(['Field C', 'Field B', 'Field A']);
      expect(all()[0]).toMatchObject({
        kind: 'calcio',
        calcioTeam: 'elders',
        operations: [
          {
            tabKey: 'calcio',
            row: {
              date: '2026-11-19',
              durationMinutes: 45,
              location: 'Field B',
              priceCents: 0,
              notes: 'elders match, we won 3-1 with Partner Name',
            },
          },
        ],
        warnings: [],
      });
      expect(summary).toMatchObject({ aiCalls: 1 });
      expect(memory.keys).toEqual(['calcio-team#elders']);
    });

    it('a remembered approval newer than the tab wins', async () => {
      sheets.rows.set('calcio', [{ date: '2026-11-12', priceCents: 0, location: 'Field B', notes: 'elders' }]);
      await memory.put({
        key: 'calcio-team#elders',
        at: '2026-11-15T20:00:00.000Z',
        suggestionId: '01JF0000000000000000000000',
        tabKey: 'calcio',
        row: { date: '2026-11-14', durationMinutes: 60, location: 'Field M', priceCents: 0, notes: 'x' },
      });
      suggester.calcioAnswer = answer;
      listing([log()]);
      await service().run();
      expect(all()[0]?.operations[0]).toMatchObject({ row: { location: 'Field M' } });
    });

    it('a failed memory read after the AI call: the tab’s venue, no retry, one AI call', async () => {
      sheets.rows.set('calcio', [{ date: '2026-11-12', priceCents: 0, location: 'Field B', notes: 'elders' }]);
      memory.latest = () => Promise.reject(new Error('dynamo down'));
      suggester.calcioAnswer = answer;
      listing([log()]);
      const summary = await service().run();
      expect(all()[0]?.operations[0]).toMatchObject({ row: { location: 'Field B' } });
      expect(summary).toMatchObject({ aiCalls: 1, cursorAdvanced: true, suggestionsCreated: 1 });
      expect(suggester.calcioCalls).toHaveLength(1);
    });

    it('no venue known: the guess, flagged', async () => {
      suggester.calcioAnswer = { ...answer, venueGuess: 'Field Z' };
      listing([log()]);
      await service().run();
      expect(all()[0]?.operations[0]).toMatchObject({ row: { location: 'Field Z' } });
      expect(messages()).toEqual(['the venue is a guess: check it']);
    });

    it('an AI failure still gives a suggestion with placeholders, naming the cause', async () => {
      suggester.fail = new SuggesterError('http_401', false);
      listing([log()]);
      const summary = await service().run();
      expect(all()[0]).toMatchObject({
        kind: 'calcio',
        operations: [{ row: { date: '2026-11-20', durationMinutes: 0, location: 'unknown' } }],
      });
      expect(all()[0]?.calcioTeam).toBeUndefined();
      expect(messages()?.[0]).toMatch(
        /^the AI could not read this log, so the date, duration and notes are placeholders: /,
      );
      expect(summary).toMatchObject({ aiFailures: 1, aiFailureCode: 'http_401', suggestionsCreated: 1 });
    });

    it('over the AI limit: placeholders, flagged, the AI not called', async () => {
      listing([log()]);
      const summary = await service({ maxAiCallsPerRun: 0 }).run();
      expect(suggester.calcioCalls).toEqual([]);
      expect(messages()?.[0]).toBe('the AI call limit was reached: the date, duration and notes are placeholders');
      expect(summary).toMatchObject({ aiCallsSkipped: 1, suggestionsCreated: 1 });
    });

    it('without AI (SUGGESTER=off/fake): placeholders, not counted, venue flagged', async () => {
      suggester.usesAi = false;
      listing([log()]);
      const summary = await service().run();
      expect(all()[0]?.operations[0]).toMatchObject({ row: { date: '2026-11-20', location: 'unknown' } });
      expect(messages()).toEqual(['no venue known: fill in the location']);
      expect(summary).toMatchObject({ aiCalls: 0 });
    });
  });

  describe('reimbursed-row duplicate check (Stage 5c)', () => {
    // The plan's case: alert $72.89 on 11/20, the partner paid back $36.45, the row is $36.44 now.
    it('flags a card append whose net row is in the tab, from the partner tab’s Venmo row', async () => {
      sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 3644 }]);
      sheets.rows.set('partner_spending', [{ date: '2026-11-20', priceCents: 3645, method: 'Venmo' }]);
      listing([wf('m1', '$72.89')]);
      await service().run();
      expect(all()[0]?.warnings).toContainEqual({
        code: 'possible_duplicate',
        opIndex: 0,
        message: 'a row on this date matches this amount minus a reimbursement already applied',
      });
    });

    it('from a reimbursement the app published', async () => {
      sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 3644 }]);
      await suggestions.create(publishedReimbursement('2026-11-21', 3645));
      listing([wf('m1', '$72.89')]);
      await service().run();
      expect(
        all()
          .find((s) => s.sourceMessageIds[0] === 'm1')
          ?.warnings.map((w) => w.code),
      ).toEqual(['possible_duplicate']);
    });

    it('pages the published listing and stops at 60 days; a failed listing only leaves that evidence out', async () => {
      sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 3644 }]);
      const recent = publishedReimbursement('2026-11-21', 3645);
      const old = { ...publishedReimbursement('2026-08-01', 3645), id: '01JF0000000000000000000098' };
      await suggestions.create(recent);
      await suggestions.create(old);
      const pages: (string | undefined)[] = [];
      suggestions.listByStatus = (status, page) => {
        pages.push(page?.cursor);
        if (status !== 'published') return Promise.resolve({ items: [] });
        // One per page, newest first, like the real index's pages.
        return Promise.resolve(
          page?.cursor === undefined ? { items: [recent], cursor: 'p2' } : { items: [old], cursor: 'p3' },
        );
      };
      listing([wf('m1', '$72.89')]);
      await service().run();
      expect(
        all()
          .find((s) => s.sourceMessageIds[0] === 'm1')
          ?.warnings.map((w) => w.code),
      ).toEqual(['possible_duplicate']);
      // Stopped at the old one: page p3 was never asked for.
      expect(pages).not.toContain('p3');

      suggestions.listByStatus = (status) =>
        status === 'published' ? Promise.reject(new Error('down')) : Promise.resolve({ items: [] });
      listing([wf('m2', '$72.89')]);
      const summary = await service().run();
      expect(summary).toMatchObject({ suggestionsCreated: 1 });
      expect(logger.lines.some((l) => l.event === 'sync.duplicate_check.reimbursements_unavailable')).toBe(true);
    });

    it('stops after REIMBURSEMENT_SCAN_LIMIT suggestions', async () => {
      let served = 0;
      suggestions.listByStatus = (status, page) => {
        if (status !== 'published') return Promise.resolve({ items: [] });
        const items = Array.from({ length: 100 }, (_, i) => ({
          ...publishedReimbursement('2026-11-21', 100),
          id: `01JF00000000000000000${String(served + i).padStart(5, '0')}`,
        }));
        served += items.length;
        return Promise.resolve({ items, cursor: `c${page?.cursor ?? ''}x` });
      };
      listing([wf('m1', '$72.89')]);
      await service().run();
      expect(served).toBeLessThanOrEqual(REIMBURSEMENT_SCAN_LIMIT + 100);
    });

    it('one warning when the exact check already flagged the same append (a pending suggestion)', async () => {
      sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 3644 }]);
      sheets.rows.set('partner_spending', [{ date: '2026-11-20', priceCents: 3645, method: 'Venmo' }]);
      listing([wf('m1', '$72.89'), wf('m2', '$72.89')]);
      await service().run();
      const second = all().find((s) => s.sourceMessageIds[0] === 'm2');
      expect(second?.warnings.filter((w) => w.code === 'possible_duplicate')).toHaveLength(1);
    });

    it('not without a known reimbursement, nor for an old published one', async () => {
      sheets.rows.set('spending', [{ date: '2026-11-20', priceCents: 3644 }]);
      await suggestions.create({
        ...publishedReimbursement('2026-11-21', 3645),
        createdAt: '2026-08-01T12:00:00.000Z',
      });
      listing([wf('m1', '$72.89')]);
      await service().run();
      expect(all().find((s) => s.sourceMessageIds[0] === 'm1')?.warnings).toEqual([]);
    });
  });

  describe('cursor', () => {
    it('without one, does nothing and says so', async () => {
      meta.cursor = undefined;
      expect(await service().run()).toMatchObject({ outcome: 'not_initialized' });
      expect(mail.calls).toEqual([]);
    });

    it('starts from a date (sync:init --since) by listing since it, then stores a history cursor', async () => {
      meta.cursor = { startFrom: '2026-11-01T04:00:00.000Z' };
      listing([wf('m1')]);
      await service().run();
      expect(mail.calls).toEqual([{ method: 'listMessageIdsSince', arg: new Date('2026-11-01T04:00:00.000Z') }]);
      // A history cursor replaces the starting point.
      const stored = await meta.getSyncCursor();
      expect(Object.keys(stored ?? {}).sort()).toEqual(['historyId', 'lastRunAt', 'lastSuccessAt']);
      expect(stored).toMatchObject({ historyId: '20' });
    });

    it('passes the last success minus a day as the fallback floor, and logs an expired history', async () => {
      mail.historyExpired = true;
      const summary = await service().run();
      expect(summary.usedFallback).toBe(true);
      expect(mail.calls[0]).toEqual({
        method: 'listNewMessageIds',
        arg: { historyId: '10', fallbackSince: new Date(NOON_NY - hours(24)) },
      });
      expect(logger.lines.some((l) => l.event === 'sync.history_expired')).toBe(true);
    });
  });

  describe('lock', () => {
    it('returns `locked` while another run holds it', async () => {
      await lock.acquire(SYNC_LOCK, SYNC_LOCK_TTL_MS);
      expect(await service().run()).toMatchObject({ outcome: 'locked' });
      expect(mail.calls).toEqual([]);
    });

    it('renews the lease during a long run, and stops if it was lost', async () => {
      listing([wf('m1'), wf('m2', '$1.00'), wf('m3', '$2.00')]);
      const getMessage = mail.getMessage.bind(mail);
      mail.getMessage = (id) => {
        clock.advance(SYNC_LOCK_TTL_MS * 0.6);
        return getMessage(id);
      };
      let renewals = 0;
      const renew = lock.renew.bind(lock);
      lock.renew = (lease, ttl) => {
        renewals++;
        return renew(lease, ttl);
      };
      await service().run();
      expect(emails.items.size).toBe(3);
      // 0.6 of the TTL passes per message (during the fetch): renewed before each message's writes, then once more
      // (forced) before the cursor write.
      expect(renewals).toBe(4);

      listing([wf('m4', '$3.00'), wf('m5', '$4.00')], '30');
      lock.loseOnRenew = true;
      await expect(service().run()).rejects.toBeInstanceOf(SyncLockLostError);
      expect(meta.cursor?.historyId).toBe('20');
    });
  });

  it('a message slower than the lease: if another run took the lock, nothing is written and its cursor is kept', async () => {
    listing([wf('slow')]);
    const getMessage = mail.getMessage.bind(mail);
    mail.getMessage = async (id) => {
      clock.advance(SYNC_LOCK_TTL_MS + 1);
      // Another run takes the expired lock and records its own cursor.
      await lock.acquire(SYNC_LOCK, SYNC_LOCK_TTL_MS);
      meta.cursor = { historyId: '99', lastSuccessAt: clock.now().toISOString() };
      return getMessage(id);
    };
    await expect(service().run()).rejects.toBeInstanceOf(SyncLockLostError);
    expect(emails.items.size).toBe(0);
    expect(all()).toEqual([]);
    expect(meta.cursor).toEqual({ historyId: '99', lastSuccessAt: clock.now().toISOString() });
    // The other run's lease is left alone.
    expect(lock.held.has(SYNC_LOCK)).toBe(true);
  });

  it('re-checks a link after a write conflict', async () => {
    listing([venmoFwd('fwd', 'You paid Partner Name $25.00', 'Thu, Nov 20, 2026 at 8:00 PM')]);
    await service().run();
    // Another writer bumps the suggestion just before the link: the link re-reads and succeeds.
    let bumped = false;
    suggestions.beforeUpdate = (s: Suggestion) => {
      if (bumped) return undefined;
      bumped = true;
      suggestions.setStatus(s.id, 'pending');
      return undefined;
    };
    listing([venmoDirect('dir', 'First Last paid you $25.00', NOON_NY + hours(3))], '30');
    const summary = await service().run();
    expect(summary).toMatchObject({ linked: 1, notStored: 0 });
    expect(all()[0]?.sourceMessageIds).toEqual(['fwd', 'dir']);
  });
});

describe('SyncService: AI (Stage 5b)', () => {
  const note = (id: string, over: Partial<DecodedMessage> = {}): DecodedMessage => ({
    id,
    internalDate: NOON_NY,
    from: `First Last <${SELF}>`,
    subject: 'whole foods',
    text: 'today I went to Whole Foods and paid 15 dollars for groceries. Partner Name came too.',
    ...over,
  });
  const fullAnswer = {
    relevant: true as const,
    tabKey: 'spending' as const,
    description: 'Groceries at Whole Foods',
    category: 'Groceries',
    method: 'Cash',
    date: '2026-11-20',
    amountText: '15',
    confidence: 0.8,
  };

  it("turns the owner's free-text note into a fallback suggestion from the redacted text", async () => {
    suggester.fallbackAnswer = fullAnswer;
    listing([note('n')]);
    const summary = await service().run();

    expect(summary).toMatchObject({
      stored: 1,
      suggested: 1,
      unparsed: 0,
      suggestionsCreated: 1,
      fallbackSuggestions: 1,
    });
    const [s] = all();
    expect(s).toMatchObject({
      kind: 'fallback',
      operations: [
        { type: 'append', tabKey: 'spending', row: { date: '2026-11-20', priceCents: 1500, method: 'Cash' } },
      ],
      warnings: [{ code: 'needs_review' }],
      confidence: 0.5,
    });
    expect(s?.parsedEvent).toBeUndefined();
    expect(emails.items.get('n')).toMatchObject({ disposition: 'suggested', suggestionIds: [s?.id] });
    const [req] = suggester.fallbackCalls;
    expect(req).toMatchObject({ mode: 'full', sender: { kind: 'owner' }, sentDate: '2026-11-20' });
    expect(req?.text).toContain('[partner] came too');
    expect(req?.text).not.toContain('Partner Name');
  });

  it("gives a fallback's category and method the dropdown option's spelling when only case differs", async () => {
    sheets.dropdowns.set('spending', { category: ['Groceries'], method: ['CASH'] });
    suggester.fallbackAnswer = { ...fullAnswer, category: 'GROCERIES' };
    listing([note('n')]);
    await service().run();
    const [s] = all();
    expect(s?.operations[0]).toMatchObject({ row: { category: 'Groceries', method: 'CASH', priceCents: 1500 } });
    expect(s?.warnings).toEqual([{ code: 'needs_review', message: expect.any(String) as string }]);
  });

  it('leaves a non-budget email in "Needs attention" with no suggestion', async () => {
    listing([{ id: 'x', internalDate: NOON_NY, from: 'news@shop.example.com', subject: 'Sale!', text: 'Big sale' }]);
    const summary = await service().run();
    expect(summary).toMatchObject({ unparsed: 1, fallbackSuggestions: 0 });
    expect(suggester.fallbackCalls).toHaveLength(1);
    expect(emails.items.get('x')).toMatchObject({ disposition: 'unparsed', suggestionIds: [] });
  });

  it('never sends account-security mail to the AI', async () => {
    listing([
      { id: 'g', internalDate: NOON_NY, from: 'no-reply@accounts.google.com', subject: 'Security alert', text: 'x' },
      note('v', { from: 'noreply@example.com', subject: 'Your verification code', text: 'code 123456' }),
    ]);
    const summary = await service().run();
    expect(summary).toMatchObject({ unparsed: 2, securitySkipped: 2 });
    expect(suggester.fallbackCalls).toEqual([]);
  });

  it('a known sender the parser cannot read gets description and category only (rule 4)', async () => {
    suggester.fallbackAnswer = fullAnswer;
    listing([
      {
        id: 'd',
        internalDate: NOON_NY,
        from: 'alerts@notify.wellsfargo.com',
        subject: 'You made a purchase over $1.00',
        text: 'A brand-new layout: 15 at CORNER DELI',
      },
    ]);
    await service().run();
    expect(suggester.fallbackCalls[0]).toMatchObject({ mode: 'judgment_only', parserId: 'wellsfargo-card' });
    const [s] = all();
    expect(s?.operations).toEqual([]);
    expect(s?.draft).toEqual({ description: 'Groceries at Whole Foods', category: 'Groceries' });
    expect(emails.items.get('d')).toMatchObject({ disposition: 'suggested', parserId: 'wellsfargo-card' });
  });

  it('when the fallback fails, the email waits in "Needs attention" and the run carries on', async () => {
    suggester.failFallback = new Error('ThrottlingException: content…');
    listing([note('n'), wf('m1')]);
    const summary = await service().run();
    expect(summary).toMatchObject({ stored: 2, unparsed: 1, suggested: 1, aiFailures: 1, cursorAdvanced: true });
    expect(logger.lines).toContainEqual({
      level: 'warn',
      event: 'sync.ai.fallback_failed',
      fields: { messageId: 'n', error: 'Error' },
    });
  });

  it('when enrichment fails, a card alert still gets its suggestion, with placeholders and needs_review', async () => {
    suggester.fail = new Error('ThrottlingException');
    listing([wf('m1')]);
    const summary = await service().run();
    expect(summary).toMatchObject({ suggested: 1, aiFailures: 1, processingErrors: 0 });
    expect(all()[0]).toMatchObject({
      kind: 'purchase',
      operations: [{ row: { description: 'CORNER DELI', category: 'Uncategorized', priceCents: 2350 } }],
      warnings: [{ code: 'needs_review', message: expect.stringContaining('placeholders') as string }],
    });
  });

  it('gives the AI rules, vocabulary, the last 50 rows, methods and memory, reading each once per run', async () => {
    rules.active = {
      ruleset: 'default',
      version: 3,
      text: 'Coffee is Coffee.',
      createdBy: 'cli',
      createdAt: new Date(NOON_NY).toISOString(),
      active: true,
    };
    sheets.vocab.set('spending', ['Food', 'Groceries']);
    sheets.rows.set(
      'spending',
      Array.from({ length: 60 }, (_, i) => ({ date: '2026-11-01', priceCents: 100 + i, category: 'Food' })),
    );
    suggester.category = 'Gifts';
    listing([wf('m1'), wf('m2', '$9.99')]);
    await service().run();

    const [ctx] = suggester.contexts;
    expect(ctx).toMatchObject({
      rulesText: 'Coffee is Coffee.',
      vocab: { spending: ['Food', 'Groceries'] },
      methods: { spending: ['Autograph Card', 'Venmo'] },
      memory: [],
    });
    expect(ctx?.recentRows.spending).toHaveLength(50);
    expect(ctx?.recentRows.spending?.at(-1)?.priceCents).toBe(159);
    expect(memory.keys).toEqual(['merchant#corner deli', 'merchant#corner deli']);
    expect(sheets.vocabReads).toEqual(['spending']);
    expect(sheets.reads).toEqual(['spending']);
    expect(all().every((s) => s.rulesVersion === 3)).toBe(true);
    // "Gifts" isn't in the tab's vocabulary (the placeholder "Uncategorized" would not be flagged).
    expect(all()[0]?.warnings).toContainEqual({
      code: 'new_category',
      opIndex: 0,
      message: "this category isn't in the tab's Category list",
    });
    // No dropdown on the fake tab: the recent rows' categories are cached, the route methods aren't.
    expect(meta.vocab.get('spending')).toMatchObject({
      categories: ['Food', 'Groceries'],
      categorySource: 'recent_rows',
    });
    expect(meta.vocab.get('spending')?.methods).toBeUndefined();
    expect(logger.lines.filter((l) => l.event === 'sync.tab_lists.fallback').map((l) => l.fields)).toEqual([
      { tabKey: 'spending', column: 'category', reason: 'no_table' },
      { tabKey: 'spending', column: 'method', reason: 'no_table' },
    ]);
  });

  it('uses a fresh vocabulary cache without reading the sheet, and survives a failed read', async () => {
    meta.vocab.set('spending', {
      tabKey: 'spending',
      categories: ['Uncategorized'],
      categorySource: 'recent_rows',
      fetchedAt: clock.now().toISOString(),
    });
    listing([wf('m1')]);
    await service().run();
    expect(sheets.vocabReads).toEqual([]);
    expect(sheets.dropdownReads).toEqual([]);
    expect(all()[0]?.warnings).toEqual([]);

    meta.vocab.clear();
    sheets.failVocab = new Error('boom');
    listing([wf('m2', '$1.00')], '30');
    expect(await service().run()).toMatchObject({ suggested: 1, cursorAdvanced: true });
    expect(all().find((s) => s.sourceMessageIds.includes('m2'))?.warnings).toEqual([]);
  });

  it('takes the Category and Method lists from the dropdowns, without reading the recent rows for them', async () => {
    sheets.dropdowns.set('spending', { category: ['Groceries', 'Gifts'], method: ['Autograph Card', 'Cash', 'Venmo'] });
    sheets.vocab.set('spending', ['Food']);
    suggester.category = 'Food';
    listing([wf('m1')]);
    await service().run();

    expect(suggester.contexts[0]).toMatchObject({
      vocab: { spending: ['Groceries', 'Gifts'] },
      methods: { spending: ['Autograph Card', 'Cash', 'Venmo'] },
    });
    expect(sheets.vocabReads).toEqual([]);
    // "Food" is in the recent rows but not in the dropdown.
    expect(all()[0]?.warnings).toContainEqual(expect.objectContaining({ code: 'new_category', opIndex: 0 }));
    expect(meta.vocab.get('spending')).toMatchObject({
      categories: ['Groceries', 'Gifts'],
      categorySource: 'dropdown',
      methods: ['Autograph Card', 'Cash', 'Venmo'],
    });
  });

  it('falls back per column: a Method dropdown with no Category dropdown', async () => {
    sheets.dropdowns.set('spending', { method: ['Cash'] });
    sheets.vocab.set('spending', ['Food']);
    listing([wf('m1')]);
    await service().run();
    expect(suggester.contexts[0]).toMatchObject({ vocab: { spending: ['Food'] }, methods: { spending: ['Cash'] } });
    expect(meta.vocab.get('spending')).toMatchObject({ categorySource: 'recent_rows', methods: ['Cash'] });
  });

  it('a failed dropdown read uses the stale cache and caches nothing; the run carries on', async () => {
    meta.vocab.set('spending', {
      tabKey: 'spending',
      categories: ['Groceries'],
      categorySource: 'dropdown',
      methods: ['Cash'],
      fetchedAt: new Date(clock.now().getTime() - VOCAB_TTL_MS - 1).toISOString(),
    });
    const stale = meta.vocab.get('spending');
    sheets.failDropdowns = new Error('boom');
    listing([wf('m1')]);
    expect(await service().run()).toMatchObject({ suggested: 1, cursorAdvanced: true });
    expect(suggester.contexts[0]).toMatchObject({
      vocab: { spending: ['Groceries'] },
      methods: { spending: ['Cash'] },
    });
    expect(meta.vocab.get('spending')).toEqual(stale);
    expect(logger.lines.some((l) => l.event === 'sync.tab_lists.unavailable')).toBe(true);
  });

  it('a failed dropdown read with nothing cached falls back to the recent rows (uncached)', async () => {
    sheets.failDropdowns = new Error('boom');
    sheets.vocab.set('spending', ['Food']);
    listing([wf('m1')]);
    expect(await service().run()).toMatchObject({ suggested: 1, cursorAdvanced: true });
    expect(suggester.contexts[0]).toMatchObject({
      vocab: { spending: ['Food'] },
      methods: { spending: ['Autograph Card', 'Venmo'] },
    });
    expect(meta.vocab.size).toBe(0);
  });

  it('a revoked token from the dropdown read still stops the run', async () => {
    sheets.failDropdowns = new GoogleApiError('sheets', 'readDropdownLists', 400, 'invalid_grant');
    listing([wf('m1')]);
    await expect(service().run()).rejects.toThrow(/invalid_grant/);
    expect(meta.cursor?.historyId).toBe('10');
  });

  it('warns, with counts only, when a routed method is missing from the Method dropdown', async () => {
    sheets.dropdowns.set('spending', { category: ['Groceries'], method: ['Venmo', 'Cash'] });
    listing([wf('m1')]);
    await service().run();
    expect(logger.lines.filter((l) => l.event === 'sync.tab_lists.routes_missing')).toEqual([
      { level: 'warn', event: 'sync.tab_lists.routes_missing', fields: { tabKey: 'spending', missing: 1, of: 2 } },
    ]);
  });

  it("gives the AI's category the option's spelling when only case differs (owner decision D3)", async () => {
    sheets.dropdowns.set('spending', { category: ['Groceries'], method: ['Autograph Card', 'Venmo'] });
    suggester.category = 'groceries';
    listing([wf('m1')]);
    await service().run();
    const [s] = all();
    expect(s?.operations[0]).toMatchObject({ row: { category: 'Groceries', method: 'Autograph Card' } });
    expect(s?.aiOperations).toEqual(s?.operations);
    expect(s?.warnings).toEqual([]);
  });

  describe('grocery stores (issue #43)', () => {
    beforeEach(() => {
      sheets.groceryStores = { ok: true, stores: ['corner grocer', "market & co's"] };
      suggester.description = 'groceries';
    });
    const groceryWarnings = () => all().flatMap((s) => s.warnings.filter((w) => w.code === 'grocery_store'));

    it('warns when the store is not exactly in the list, without changing it', async () => {
      suggester.period = 'Corner Grocer';
      listing([wf('m1')]);
      await service().run();
      const [s] = all();
      expect(s?.operations[0]).toMatchObject({ row: { description: 'groceries', period: 'Corner Grocer' } });
      expect(groceryWarnings()).toEqual([
        { code: 'grocery_store', opIndex: 0, message: "this store isn't in Grocery stores tracked" },
      ]);
    });

    it('no warning for a listed store; the list is read once per run', async () => {
      suggester.period = "market & co's";
      listing([wf('m1'), wf('m2', '$9.99')]);
      await service().run();
      expect(all()).toHaveLength(2);
      expect(groceryWarnings()).toEqual([]);
      expect(sheets.groceryStoresReads).toBe(1);
      // And cached in Meta for the next 15 minutes.
      expect(meta.groceryStores?.stores).toEqual(['corner grocer', "market & co's"]);
    });

    it('warns about a blank Period even with the list off', async () => {
      sheets.groceryStores = { ok: false, reason: 'not_configured' };
      listing([wf('m1')]);
      await service().run();
      expect(groceryWarnings()).toEqual([
        { code: 'grocery_store', opIndex: 0, message: 'no store in Period: a groceries row needs one' },
      ]);
      expect(logger.lines.some((l) => l.event === 'sync.grocery_stores.unavailable')).toBe(false);
    });

    it('a failed read only drops the "not in the list" check, and is logged without values', async () => {
      sheets.failGroceryStores = new GoogleApiError('sheets', 'readGroceryStores', 400, 'INVALID_ARGUMENT');
      suggester.period = 'Anywhere';
      listing([wf('m1')]);
      await service().run();
      expect(all()).toHaveLength(1);
      expect(groceryWarnings()).toEqual([]);
      expect(logger.lines.find((l) => l.event === 'sync.grocery_stores.unavailable')?.fields).toEqual({
        error: expect.stringContaining('readGroceryStores') as unknown,
        stale: false,
      });
    });

    it('a revoked token from the store list read still stops the run', async () => {
      sheets.failGroceryStores = new GoogleApiError('sheets', 'readGroceryStores', 400, 'invalid_grant');
      listing([wf('m1')]);
      await expect(service().run()).rejects.toThrow(/invalid_grant/);
    });

    it('never reads the list without a groceries row', async () => {
      suggester.description = undefined;
      listing([wf('m1')]);
      await service().run();
      expect(sheets.groceryStoresReads).toBe(0);
    });
  });

  it('stops calling the AI once the run reaches its limit (spending guard)', async () => {
    suggester.fallbackAnswer = fullAnswer;
    listing([wf('m1'), wf('m2', '$9.99'), note('n')]);
    const summary = await service({ maxAiCallsPerRun: 1 }).run();

    expect(summary).toMatchObject({
      aiCalls: 1,
      aiCallsSkipped: 2,
      aiLimit: 'run',
      suggested: 2,
      unparsed: 1,
      cursorAdvanced: true,
    });
    expect(suggester.purchaseCalls).toHaveLength(1);
    expect(suggester.fallbackCalls).toEqual([]);
    const second = all().find((s) => s.sourceMessageIds.includes('m2'));
    expect(second?.warnings).toContainEqual(AI_CAP_WARNING);
    expect(second?.operations[0]).toMatchObject({ row: { description: 'CORNER DELI', priceCents: 999 } });
    expect(logger.lines.filter((l) => l.event === 'sync.ai.limit_reached')).toHaveLength(1);
  });

  it('with AI off (SUGGESTER=off), applies no AI limits, counts nothing and skips the prompt reads', async () => {
    suggester.usesAi = false;
    sheets.vocab.set('spending', ['Food']);
    sheets.rows.set('spending', [{ date: '2026-11-01', priceCents: 100, category: 'Food' }]);
    listing([wf('m1'), wf('m2', '$2.00'), wf('m3', '$3.00')]);
    const summary = await service({ maxAiCallsPerRun: 1, maxAiCallsPerDay: 1 }).run();

    expect(summary).toMatchObject({ suggested: 3, aiCalls: 0, aiCallsSkipped: 0 });
    expect(summary.aiLimit).toBeUndefined();
    expect(all().every((s) => s.warnings.length === 0)).toBe(true);
    expect(meta.aiUsage.size).toBe(0);
    expect(sheets.vocabReads).toEqual([]);
    expect(memory.keys).toEqual([]);
    // The duplicate check still reads the tab.
    expect(sheets.reads).toEqual(['spending']);
  });

  it('counts calls per run: the next run starts again from zero', async () => {
    listing([wf('m1')]);
    expect(await service({ maxAiCallsPerRun: 1 }).run()).toMatchObject({ aiCalls: 1, aiCallsSkipped: 0 });
    listing([wf('m2', '$1.00')], '30');
    expect(await service({ maxAiCallsPerRun: 1 }).run()).toMatchObject({ aiCalls: 1, aiCallsSkipped: 0 });
  });

  it('holds a daily limit across runs, per New York day', async () => {
    listing([wf('m1'), wf('m2', '$2.00')]);
    expect(await service({ maxAiCallsPerDay: 3 }).run()).toMatchObject({ aiCalls: 2, aiCallsSkipped: 0 });
    listing([wf('m3', '$3.00'), wf('m4', '$4.00')], '30');
    const second = await service({ maxAiCallsPerDay: 3 }).run();
    expect(second).toMatchObject({ aiCalls: 1, aiCallsSkipped: 1, aiLimit: 'day', suggested: 2 });
    expect(suggester.purchaseCalls).toHaveLength(3);
    expect(logger.lines).toContainEqual({
      level: 'warn',
      event: 'sync.ai.limit_reached',
      fields: { limit: 'day', max: 3, messageId: 'm4' },
    });
    // 48 h after the first day: a new New York day, a fresh count.
    clock.ms += hours(24);
    listing([wf('m5', '$5.00')], '40');
    expect(await service({ maxAiCallsPerDay: 3 }).run()).toMatchObject({ aiCalls: 1, aiCallsSkipped: 0 });
    expect([...meta.aiUsage.values()]).toEqual([3, 1]);
  });

  it('flood breaker: above the listing limit, processes nothing, keeps the cursor and records the error', async () => {
    listing([wf('m1'), wf('m2', '$2.00'), wf('m3', '$3.00')]);
    const before = meta.cursor;
    await expect(service({ maxNewMessagesPerRun: 2 }).run()).rejects.toBeInstanceOf(SyncFloodError);
    expect(mail.fetched).toEqual([]);
    expect(emails.items.size).toBe(0);
    expect(suggester.purchaseCalls).toEqual([]);
    expect(meta.cursor).toMatchObject({ historyId: before?.historyId, lastSuccessAt: before?.lastSuccessAt });
    expect(meta.cursor?.lastError).toBe(
      'SyncFloodError: 3 messages listed, more than 2 of them new (the flood limit); nothing was processed',
    );
    expect(lock.held.has(SYNC_LOCK)).toBe(false);

    // After a look at the inbox, one run with allowFlood processes the backlog (AI limits still apply).
    const summary = await service({ maxNewMessagesPerRun: 2, allowFlood: true, maxAiCallsPerRun: 2 }).run();
    expect(summary).toMatchObject({ stored: 3, aiCalls: 2, aiCallsSkipped: 1, cursorAdvanced: true });
  });

  it('an --allow-flood run that could not advance the cursor does not re-arm the breaker', async () => {
    listing([wf('m1'), wf('m2', '$2.00'), wf('m3', '$3.00')]);
    mail.fail.get = (id) => (id === 'm2' ? new Error('Gmail 503') : undefined);
    const first = await service({ maxNewMessagesPerRun: 2, allowFlood: true }).run();
    expect(first).toMatchObject({ stored: 2, notStored: 1, cursorAdvanced: false });

    // The next normal run re-lists all three, but only one isn't stored yet: under the limit, so it proceeds.
    mail.fail.get = undefined;
    expect(await service({ maxNewMessagesPerRun: 2 }).run()).toMatchObject({
      alreadyStored: 2,
      stored: 1,
      cursorAdvanced: true,
    });
  });

  it('a trashed flood allowed once stays allowed until the cursor advances, then the breaker is armed again', async () => {
    // A flood the owner trashed: still listed (history), fetched and skipped, never stored; plus one real alert.
    for (const id of ['f1', 'f2', 'f3'])
      mail.add({ id, internalDate: NOON_NY, from: 'spam@x.example', subject: 'x' }, ['TRASH']);
    mail.add(wf('real'));
    mail.listing = { ids: ['f1', 'f2', 'f3', 'real'], nextHistoryId: '20' };
    mail.fail.get = (id) => (id === 'real' ? new Error('Gmail 503') : undefined);
    const first = await service({ maxNewMessagesPerRun: 2, allowFlood: true }).run();
    expect(first).toMatchObject({ skipped: 3, notStored: 1, cursorAdvanced: false });
    expect(meta.cursor?.floodAllowed).toBe(true);

    // A normal scheduled run re-lists the same backlog (3 skipped, never stored) and keeps going instead of tripping.
    mail.fail.get = undefined;
    expect(await service({ maxNewMessagesPerRun: 2 }).run()).toMatchObject({ stored: 1, cursorAdvanced: true });
    expect(meta.cursor?.floodAllowed).toBeUndefined();

    // A new flood later trips the breaker again.
    listing([wf('n1', '$1.00'), wf('n2', '$2.00'), wf('n3', '$3.00')], '30');
    await expect(service({ maxNewMessagesPerRun: 2 }).run()).rejects.toBeInstanceOf(SyncFloodError);
  });

  it('a small --allow-flood run (under the limit) does not mark the cursor', async () => {
    listing([wf('m1'), wf('m2', '$2.00')]);
    mail.fail.get = (id) => (id === 'm2' ? new Error('Gmail 503') : undefined);
    expect(await service({ maxNewMessagesPerRun: 5, allowFlood: true }).run()).toMatchObject({ cursorAdvanced: false });
    expect(meta.cursor?.floodAllowed).toBeUndefined();
  });

  it('a run-stopping error keeps floodAllowed on the cursor', async () => {
    meta.cursor = { historyId: '10', lastSuccessAt: new Date(NOON_NY).toISOString(), floodAllowed: true };
    mail.fail.list = () => new Error('Gmail 500');
    await expect(service().run()).rejects.toThrow();
    expect(meta.cursor).toMatchObject({ floodAllowed: true, lastError: 'Error' });
  });

  it('a listing at the limit is processed normally', async () => {
    listing([wf('m1'), wf('m2', '$2.00')]);
    expect(await service({ maxNewMessagesPerRun: 2 }).run()).toMatchObject({ stored: 2 });
  });

  it('retries a message (no uncounted AI call) when the daily counter can’t be written', async () => {
    meta.failAiUsage = new Error('ThrottlingException');
    listing([wf('m1')]);
    expect(await service().run()).toMatchObject({ notStored: 1, aiCalls: 0, cursorAdvanced: false });
    expect(suggester.purchaseCalls).toEqual([]);
  });

  it('after a crash, a fallback suggestion is reused without a second AI call', async () => {
    suggester.fallbackAnswer = fullAnswer;
    listing([note('n')]);
    emails.failCreate = () => new Error('crashed before the email was stored');
    await service().run();
    emails.failCreate = undefined;
    expect(await service().run()).toMatchObject({ stored: 1, suggestionsCreated: 0, fallbackSuggestions: 0 });
    expect(all()).toHaveLength(1);
    expect(suggester.fallbackCalls).toHaveLength(1);
    expect(emails.items.get('n')).toMatchObject({ disposition: 'suggested' });
  });
});

describe('SyncService: AI health (item 7 before Stage 8)', () => {
  const keyRejected = () => new SuggesterError('http_401', false);
  const throttled = () => new SuggesterError('http_429', true);
  const note = (id: string): DecodedMessage => ({
    id,
    internalDate: NOON_NY,
    from: `First Last <${SELF}>`,
    subject: 'whole foods',
    text: 'paid 15 dollars for groceries',
  });
  const RUN_AT = () => clock.now().toISOString();

  it('a run where every AI call fails records the code on the cursor and names it on the suggestion', async () => {
    suggester.fail = keyRejected();
    listing([wf('m1'), wf('m2', '$9.99')]);
    const summary = await service().run();

    expect(summary).toMatchObject({ aiCalls: 2, aiFailures: 2, aiFailureCode: 'http_401' });
    expect(meta.cursor?.lastAiIssue).toEqual({
      at: RUN_AT(),
      kind: 'failed',
      code: 'http_401',
      failures: 2,
      skipped: 0,
    });
    expect(all()[0]?.warnings).toContainEqual({
      code: 'needs_review',
      message:
        'the AI could not suggest a description or category, so these are placeholders: the API key was rejected ' +
        '(expired or revoked)',
    });
    // describeError now prints our own suggester errors' (value-free) message, not just the class name.
    expect(logger.lines).toContainEqual({
      level: 'warn',
      event: 'sync.ai.enrich_failed',
      fields: { messageId: 'm1', error: 'SuggesterError: ai call failed: http_401' },
    });
  });

  it('a later run whose AI calls all succeed clears it', async () => {
    meta.cursor = {
      ...meta.cursor,
      lastAiIssue: { at: RUN_AT(), kind: 'failed', code: 'http_401', failures: 2, skipped: 0 },
    };
    listing([wf('m1')]);
    await service().run();
    expect(meta.cursor.lastAiIssue).toBeUndefined();
  });

  it('a run with no AI calls leaves it as is (no mail is not a sign the key works)', async () => {
    const issue = {
      at: '2026-11-01T00:00:00.000Z',
      kind: 'failed' as const,
      code: 'http_401',
      failures: 2,
      skipped: 0,
    };
    meta.cursor = { ...meta.cursor, lastAiIssue: issue };
    listing([]);
    await service().run();
    expect(meta.cursor.lastAiIssue).toEqual(issue);
  });

  it('a mixed run (one failure, one success) sets it: cleared only by a clean run (owner decision D1)', async () => {
    suggester.failEach.push(throttled(), undefined);
    listing([wf('m1'), wf('m2', '$9.99')]);
    await service().run();
    expect(meta.cursor?.lastAiIssue).toEqual({
      at: RUN_AT(),
      kind: 'failed',
      code: 'http_429',
      failures: 1,
      skipped: 0,
    });
  });

  it('a key problem outranks a later temporary failure in the same run', async () => {
    suggester.failEach.push(keyRejected(), throttled());
    listing([wf('m1'), wf('m2', '$9.99')]);
    await service().run();
    expect(meta.cursor?.lastAiIssue).toMatchObject({ code: 'http_401', failures: 2 });
  });

  it('records a reached limit as kind limit, and the email waiting in Needs attention says so', async () => {
    listing([wf('m1'), note('n')]);
    await service({ maxAiCallsPerRun: 1 }).run();
    expect(meta.cursor?.lastAiIssue).toEqual({ at: RUN_AT(), kind: 'limit', failures: 0, skipped: 1, limit: 'run' });
    expect(emails.items.get('n')?.noSuggestion).toEqual({ reason: 'ai_limit' });
  });

  it('an error that is not a SuggesterError is recorded as unexpected, never by its message', async () => {
    suggester.fail = new Error('something with email text in it');
    listing([wf('m1')]);
    await service().run();
    expect(meta.cursor?.lastAiIssue).toMatchObject({ code: 'unexpected' });
    expect(JSON.stringify(meta.cursor)).not.toContain('email text');
  });

  it('keeps it on a cursor that could not advance', async () => {
    suggester.fail = keyRejected();
    mail.fail.get = (id) => (id === 'm2' ? new GoogleApiError('gmail', 'messages.get', 503, 'UNAVAILABLE') : undefined);
    listing([wf('m1'), wf('m2', '$9.99')]);
    const summary = await service().run();
    expect(summary.cursorAdvanced).toBe(false);
    expect(meta.cursor?.lastAiIssue).toMatchObject({ kind: 'failed', code: 'http_401', failures: 1 });
  });

  it('a run stopped by a fatal error still records the AI failures it saw first', async () => {
    suggester.fail = keyRejected();
    mail.fail.get = (id) => (id === 'm2' ? new WrongMailboxError() : undefined);
    listing([wf('m1'), wf('m2', '$9.99')]);
    await expect(service().run()).rejects.toBeInstanceOf(WrongMailboxError);
    expect(meta.cursor?.lastError).toMatch(/WrongMailboxError/);
    expect(meta.cursor?.lastAiIssue).toMatchObject({ kind: 'failed', code: 'http_401', failures: 1 });
  });

  describe('why an unparsed email has no suggestion', () => {
    it('the AI failed: the reason and the code', async () => {
      suggester.failFallback = keyRejected();
      listing([note('n')]);
      await service().run();
      expect(emails.items.get('n')).toMatchObject({
        disposition: 'unparsed',
        noSuggestion: { reason: 'ai_failed', aiCode: 'http_401' },
      });
      expect(meta.cursor?.lastAiIssue).toMatchObject({ code: 'http_401', failures: 1 });
    });

    it('not budget-related, or no AI asked (SUGGESTER=off/fake)', async () => {
      listing([note('n')]);
      await service().run();
      expect(emails.items.get('n')?.noSuggestion).toEqual({ reason: 'not_budget' });

      suggester.usesAi = false;
      listing([note('o')]);
      await service().run();
      expect(emails.items.get('o')?.noSuggestion).toEqual({ reason: 'ai_off' });
    });

    it('account-security mail', async () => {
      listing([
        { id: 'g', internalDate: NOON_NY, from: 'no-reply@accounts.google.com', subject: 'Security alert', text: 'x' },
      ]);
      await service().run();
      expect(emails.items.get('g')?.noSuggestion).toEqual({ reason: 'account_security' });
    });

    it('nothing on a suggested or ignored email', async () => {
      listing([wf('m1'), venmoDirect('r', 'Someone requests $5.00', NOON_NY)]);
      await service().run();
      expect(emails.items.get('m1')?.noSuggestion).toBeUndefined();
      expect(emails.items.get('r')).toMatchObject({ disposition: 'ignored' });
      expect(emails.items.get('r')?.noSuggestion).toBeUndefined();
    });
  });
});

describe('nextAiIssue', () => {
  const base = { aiFailures: 0, aiCalls: 0, aiCallsSkipped: 0 } as SyncSummary;
  const at = '2026-12-01T00:00:00.000Z';
  const prev = {
    at: '2026-11-30T00:00:00.000Z',
    kind: 'limit' as const,
    failures: 0,
    skipped: 3,
    limit: 'day' as const,
  };
  it('follows D1', () => {
    expect(nextAiIssue(prev, base, at)).toBe(prev);
    expect(nextAiIssue(prev, { ...base, aiCalls: 1 }, at)).toBeUndefined();
    expect(nextAiIssue(undefined, { ...base, aiCalls: 2, aiFailures: 1, aiFailureCode: 'timeout' }, at)).toEqual({
      at,
      kind: 'failed',
      code: 'timeout',
      failures: 1,
      skipped: 0,
    });
    expect(nextAiIssue(undefined, { ...base, aiCallsSkipped: 2, aiLimit: 'day' }, at)).toEqual({
      at,
      kind: 'limit',
      failures: 0,
      skipped: 2,
      limit: 'day',
    });
  });
});

describe('suggesterErrorCode', () => {
  it('takes the code of a SuggesterError, and only a well-formed one', () => {
    expect(suggesterErrorCode(new SuggesterError('http_401', false))).toBe('http_401');
    expect(suggesterErrorCode(new SuggesterError('Bad Code!', false))).toBe('unexpected');
    // The constructor itself keeps a malformed code out of the message describeError prints.
    const odd = new SuggesterError('Invalid key sk-ant-xyz', false);
    expect([odd.code, odd.message]).toEqual(['unexpected', 'ai call failed: unexpected']);
    expect(suggesterErrorCode(new Error('x'))).toBe('unexpected');
  });
});
