import { emailBlobKeys, testing } from '@budget-helper/app-services';
import type { Permission } from '@budget-helper/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, Tokens } from '../auth/tokens.js';
import { TEST_SECRET, csrfHeaders, makeTestApp, type TestApp } from '../test-helpers.js';

const { suggestion, sid, email, spendingRow, appendOp } = testing;

const WRITER = 'writer@example.com';
let t: TestApp;
let cookie: string;

async function signIn(address: string, perms: Permission[]): Promise<string> {
  t.users.add(address, perms);
  return `${SESSION_COOKIE}=${await new Tokens(TEST_SECRET, t.clock).signSession(address)}`;
}

const get = (path: string, c = cookie) => t.app.request(path, { headers: { cookie: c } });
const send = (method: string, path: string, body?: unknown, c = cookie) =>
  t.app.request(path, {
    method,
    headers: { cookie: c, 'content-type': 'application/json', ...csrfHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(async () => {
  t = makeTestApp();
  cookie = await signIn(WRITER, ['read', 'write']);
});

describe('permissions on the new routes', () => {
  const reads = [
    '/api/suggestions',
    `/api/suggestions/${sid(1)}`,
    '/api/emails',
    '/api/sync/status',
    '/api/meta/tabs',
    '/api/rules',
    '/api/rules/versions',
  ];
  const writes: [string, string][] = [
    ['PATCH', `/api/suggestions/${sid(1)}`],
    ['POST', `/api/suggestions/${sid(1)}/approve`],
    ['POST', `/api/suggestions/${sid(1)}/reject`],
    ['POST', `/api/suggestions/${sid(1)}/retry`],
    ['POST', `/api/suggestions/${sid(1)}/pick-row`],
    ['POST', `/api/suggestions/${sid(1)}/ask-partner`],
    ['POST', `/api/suggestions/${sid(1)}/answer-partner`],
    ['POST', '/api/emails/m1/dismiss'],
    ['POST', '/api/emails/m1/suggestion'],
    ['POST', '/api/sync'],
  ];

  it('no session → 401 everywhere', async () => {
    for (const p of reads) expect((await get(p, '')).status, p).toBe(401);
    for (const [m, p] of writes) expect((await send(m, p, { version: 0 }, '')).status, p).toBe(401);
  });

  it('read-only users can read but not write; write-only users can’t read', async () => {
    const reader = await signIn('reader@example.com', ['read']);
    for (const [m, p] of writes) expect((await send(m, p, { version: 0 }, reader)).status, p).toBe(403);
    const writer = await signIn('writeonly@example.com', ['write']);
    for (const p of reads) expect((await get(p, writer)).status, p).toBe(403);
  });

  it('PUT /rules needs admin', async () => {
    expect((await send('PUT', '/api/rules', { text: 'x' })).status).toBe(403);
    const admin = await signIn('admin@example.com', ['read', 'write', 'admin']);
    const res = await send('PUT', '/api/rules', { text: 'groceries → store name' }, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 1, active: true, createdBy: 'admin@example.com' });
    expect(await (await get('/api/rules')).json()).toMatchObject({ rules: { version: 1 } });
  });

  it('GET /rules/versions: every version newest first, for read users (D4)', async () => {
    expect(await (await get('/api/rules/versions')).json()).toEqual({ versions: [] });
    const admin = await signIn('admin@example.com', ['read', 'write', 'admin']);
    await send('PUT', '/api/rules', { text: 'v1 text' }, admin);
    await send('PUT', '/api/rules', { text: 'v2 text' }, admin);
    const reader = await signIn('reader@example.com', ['read']);
    const res = (await (await get('/api/rules/versions', reader)).json()) as {
      versions: { version: number; active: boolean; text: string }[];
    };
    expect(res.versions.map((v) => [v.version, v.active, v.text])).toEqual([
      [2, true, 'v2 text'],
      [1, false, 'v1 text'],
    ]);
  });

  it('state-changing routes need the CSRF header', async () => {
    await t.stores.suggestions.create(suggestion(1));
    const res = await t.app.request(`/api/suggestions/${sid(1)}/reject`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ version: 0 }),
    });
    expect(res.status).toBe(403);
    expect((await t.stores.suggestions.get(sid(1)))?.status).toBe('pending');
  });
});

describe('suggestions', () => {
  it('lists pending by default and shows one with its email summaries (no body)', async () => {
    await t.stores.suggestions.create(suggestion(1));
    await t.stores.suggestions.create(suggestion(2, { status: 'rejected' }));
    await t.stores.emails.create(email('m1', { suggestionIds: [sid(1)], blobKeyText: 'emails/m1/body.txt' }));
    const list = (await (await get('/api/suggestions')).json()) as { items: { id: string }[] };
    expect(list.items.map((s) => s.id)).toEqual([sid(1)]);
    const detail = (await (await get(`/api/suggestions/${sid(1)}`)).json()) as Record<string, unknown>;
    expect(detail.emails).toEqual([
      {
        messageId: 'm1',
        from: 'Bank <alerts@example.com>',
        subject: 'You made a purchase',
        internalDate: Date.parse(testing.T0),
        disposition: 'suggested',
      },
    ]);
    expect(detail.missingMessageIds).toEqual([]);
  });

  it('approve writes the row once and returns the published suggestion', async () => {
    await t.stores.suggestions.create(suggestion(1));
    const res = await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 0 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'published',
      opStatus: [{ index: 0, state: 'done', rowNumber: 2 }],
    });
    expect(t.stores.sheets.row('spending', 2)).toEqual(spendingRow());
    // A second approve with the old version: conflict, nothing written.
    const again = await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 0 });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'version_conflict' } });
    expect(t.stores.sheets.writes).toHaveLength(1);
  });

  it('approve with edited operations; invalid operations → 400 with paths and codes only', async () => {
    await t.stores.suggestions.create(suggestion(1));
    const bad = await send('POST', `/api/suggestions/${sid(1)}/approve`, {
      version: 0,
      operations: [{ ...appendOp(), row: { ...spendingRow(), description: '', priceCents: 1.5 } }],
    });
    expect(bad.status).toBe(400);
    const body = JSON.stringify(await bad.json());
    expect(body).toContain('validation_failed');
    expect(body).not.toContain('Corner Deli');
    const ok = await send('POST', `/api/suggestions/${sid(1)}/approve`, {
      version: 0,
      operations: [appendOp({ description: 'Deli lunch' })],
    });
    expect(await ok.json()).toMatchObject({ status: 'published' });
    expect(t.stores.sheets.row('spending', 2)).toMatchObject({ description: 'Deli lunch' });
  });

  it('an adjust without a row is refused at approve (400), and a missing suggestion is 404', async () => {
    await t.stores.suggestions.create(
      suggestion(1, { kind: 'reimbursement', operations: [{ type: 'adjust', tabKey: 'spending', deltaCents: -500 }] }),
    );
    const res = await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'validation_failed', details: { problems: [{ code: 'adjust_without_row', opIndex: 0 }] } },
    });
    expect((await send('POST', `/api/suggestions/${sid(9)}/approve`, { version: 0 })).status).toBe(404);
  });

  it('a failed publish answers 200 with publish_failed; retry then publishes', async () => {
    await t.stores.suggestions.create(suggestion(1));
    t.stores.sheets.beforeWrite = () => new Error('boom');
    const failed = (await (await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 0 })).json()) as {
      status: string;
      version: number;
      publishError: string;
    };
    expect(failed).toMatchObject({ status: 'publish_failed', publishError: 'internal: Error' });
    t.stores.sheets.beforeWrite = undefined;
    const res = await send('POST', `/api/suggestions/${sid(1)}/retry`, { version: failed.version });
    expect(await res.json()).toMatchObject({ status: 'published' });
  });

  it('edit and reject respect version; reject of a rejected one is invalid_state', async () => {
    await t.stores.suggestions.create(suggestion(1));
    const edited = await send('PATCH', `/api/suggestions/${sid(1)}`, {
      version: 0,
      operations: [appendOp({ category: 'Lunch' })],
    });
    expect(await edited.json()).toMatchObject({ version: 1 });
    expect((await send('POST', `/api/suggestions/${sid(1)}/reject`, { version: 0 })).status).toBe(409);
    expect((await send('POST', `/api/suggestions/${sid(1)}/reject`, { version: 1, note: 'manual' })).status).toBe(200);
    const again = await send('POST', `/api/suggestions/${sid(1)}/reject`, { version: 2 });
    expect(await again.json()).toMatchObject({ error: { code: 'invalid_state' } });
  });

  it('candidates and pick-row', async () => {
    t.stores.sheets.type(
      'spending',
      2,
      spendingRow({ date: '2026-11-14', description: 'Pizza dinner', priceCents: 7289 }),
    );
    await t.stores.suggestions.create(
      suggestion(1, {
        kind: 'reimbursement',
        operations: [{ type: 'adjust', tabKey: 'spending', deltaCents: -3645 }],
        parsedEvent: {
          type: 'venmo_payment',
          direction: 'received',
          counterpartyName: 'Friend One',
          amountCents: 3645,
          note: 'pizza',
          date: '2026-11-20',
          envelope: { kind: 'forwarded', by: 'you@example.com' },
        },
      }),
    );
    const cands = await (await get(`/api/suggestions/${sid(1)}/candidates`)).json();
    expect(cands).toMatchObject({ adjusts: [{ opIndex: 0, tabKey: 'spending', candidates: [{ rowNumber: 2 }] }] });
    const picked = await send('POST', `/api/suggestions/${sid(1)}/pick-row`, { version: 0, opIndex: 0, rowNumber: 2 });
    expect(await picked.json()).toMatchObject({
      operations: [
        { rowRef: { rowNumber: 2, expected: { date: '2026-11-14', description: 'Pizza dinner', priceCents: 7289 } } },
      ],
    });
    const approved = await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 1 });
    expect(await approved.json()).toMatchObject({ status: 'published' });
    expect(t.stores.sheets.row('spending', 2)).toMatchObject({ priceCents: 3644 });
  });
});

describe('ask partner', () => {
  it('flags with a question, lists only flagged ones, hands back with a reply, all recorded', async () => {
    await t.stores.suggestions.create(suggestion(1));
    await t.stores.suggestions.create(suggestion(2));
    const flagged = await send('POST', `/api/suggestions/${sid(1)}/ask-partner`, {
      version: 0,
      question: '  What was this?  ',
    });
    expect(flagged.status).toBe(200);
    expect(await flagged.json()).toMatchObject({
      version: 1,
      status: 'pending',
      askPartner: { by: WRITER, question: 'What was this?' },
    });

    const list = (await (await get('/api/suggestions?status=pending&askPartner=true')).json()) as {
      items: { id: string }[];
    };
    expect(list.items.map((s) => s.id)).toEqual([sid(1)]);

    const partner = await signIn('partner@example.com', ['read', 'write']);
    const back = await send(
      'POST',
      `/api/suggestions/${sid(1)}/answer-partner`,
      { version: 1, note: 'Coffee' },
      partner,
    );
    expect(back.status).toBe(200);
    expect(await back.json()).not.toHaveProperty('askPartner');
    const detail = (await (await get(`/api/suggestions/${sid(1)}`)).json()) as {
      interactions: { action: string; userEmail: string; note?: string }[];
    };
    expect(detail.interactions.map((i) => [i.action, i.userEmail, i.note])).toEqual([
      ['ask_partner', WRITER, 'What was this?'],
      ['answer_partner', 'partner@example.com', 'Coffee'],
    ]);
    // The question and reply are user text: never logged.
    expect(t.logger.text()).not.toMatch(/What was this|Coffee/);
  });

  it('refuses a stale version, a suggestion not flagged or not pending, and bad bodies', async () => {
    await t.stores.suggestions.create(suggestion(1));
    await t.stores.suggestions.create(suggestion(2, { status: 'rejected' }));
    const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
    expect(await code(await send('POST', `/api/suggestions/${sid(1)}/answer-partner`, { version: 0 }))).toBe(
      'invalid_state',
    );
    expect(await code(await send('POST', `/api/suggestions/${sid(2)}/ask-partner`, { version: 0 }))).toBe(
      'invalid_state',
    );
    expect(await code(await send('POST', `/api/suggestions/${sid(1)}/ask-partner`, { version: 3 }))).toBe(
      'version_conflict',
    );
    for (const bad of [{ version: 0, question: 'x'.repeat(501) }, { version: 0, question: '   ' }, {}]) {
      const res = await send('POST', `/api/suggestions/${sid(1)}/ask-partner`, bad);
      expect(res.status).toBe(400);
    }
    expect(await code(await send('POST', `/api/suggestions/${sid(9)}/ask-partner`, { version: 0 }))).toBe('not_found');
    expect((await t.stores.suggestions.get(sid(1)))?.askPartner).toBeUndefined();
  });

  it('the labels come with the sync status', async () => {
    expect(await (await get('/api/sync/status')).json()).toMatchObject({
      partnerReviewLabel: 'Ask partner',
      partnerTabLabel: 'Partner spending',
    });
  });

  it('the last AI issue comes with the sync status (item 7 before Stage 8)', async () => {
    const lastAiIssue = {
      at: '2026-12-01T14:00:00.000Z',
      kind: 'failed' as const,
      code: 'http_401',
      failures: 2,
      skipped: 0,
    };
    t.stores.meta.cursor = { historyId: '1', lastAiIssue };
    expect(await (await get('/api/sync/status')).json()).toMatchObject({ lastAiIssue });
  });
});

describe('emails', () => {
  it('lists unparsed by default; raw content comes back as a JSON string, never text/html', async () => {
    const keys = emailBlobKeys('m1');
    await t.stores.emails.create(email('m1', { disposition: 'unparsed', blobKeyHtml: keys.html }));
    await t.stores.blobs.put(keys.html, '<p>hi <script>x</script></p>');
    const list = (await (await get('/api/emails')).json()) as { items: { messageId: string }[] };
    expect(list.items.map((e) => e.messageId)).toEqual(['m1']);
    const raw = await get('/api/emails/m1/raw?format=html');
    expect(raw.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await raw.json()).toEqual({ format: 'html', content: '<p>hi <script>x</script></p>' });
    expect((await get('/api/emails/m1/raw?format=text')).status).toBe(404);
    expect((await get('/api/emails/m1/raw?format=bogus')).status).toBe(400);
  });

  it('dismissed=false lists only emails still waiting, dismissed=true only dismissed ones, newest first', async () => {
    await t.stores.emails.create(email('old', { disposition: 'ignored', internalDate: 1000 }));
    await t.stores.emails.create(email('new', { disposition: 'ignored', internalDate: 3000 }));
    await t.stores.emails.create(
      email('done', { disposition: 'ignored', internalDate: 2000, dismissedAt: '2026-11-20T10:00:00.000Z' }),
    );
    const ids = async (q: string) =>
      (
        (await (await get(`/api/emails?disposition=ignored${q}`)).json()) as { items: { messageId: string }[] }
      ).items.map((e) => e.messageId);
    expect(await ids('')).toEqual(['new', 'done', 'old']);
    expect(await ids('&dismissed=false')).toEqual(['new', 'old']);
    expect(await ids('&dismissed=true')).toEqual(['done']);
    expect((await get('/api/emails?dismissed=yes')).status).toBe(400);
  });

  it('dismiss marks it dismissed by the signed-in user; with trash disabled nothing is trashed', async () => {
    await t.stores.emails.create(email('m1', { disposition: 'unparsed' }));
    const res = await send('POST', '/api/emails/m1/dismiss', { version: 0 });
    expect(await res.json()).toMatchObject({ dismissedBy: WRITER, dismissedAt: t.clock.now().toISOString() });
    expect(t.stores.mail.trashed).toEqual([]);
    expect(t.logger.text()).not.toContain(WRITER);
  });

  it('an unreadable placeholder (sync gave up on it) is listed, carries gaveUp, and can be dismissed', async () => {
    const gaveUp = {
      at: '2026-11-21T10:00:00.000Z',
      firstFailedAt: '2026-11-20T10:00:00.000Z',
      runs: 3,
      step: 'fetch',
      code: 'GoogleApiError: HTTP 500',
    } as const;
    const placeholder = email('gone', { disposition: 'unreadable', from: '', subject: '', gaveUp });
    Reflect.deleteProperty(placeholder, 'threadId'); // never fetched
    await t.stores.emails.create(placeholder);
    const list = async () =>
      ((await (await get('/api/emails?disposition=unreadable&dismissed=false')).json()) as { items: unknown[] }).items;
    expect(await list()).toEqual([expect.objectContaining({ messageId: 'gone', gaveUp })]);
    const res = await send('POST', '/api/emails/gone/dismiss', { version: 0 });
    expect(res.status).toBe(200);
    expect(await list()).toEqual([]);
  });

  it('Add to budget: a manual suggestion, the email leaves Needs attention, approve writes one row', async () => {
    t.stores.mail.resolveAction = 'label';
    await t.stores.emails.create(email('m1', { disposition: 'unparsed', subject: 'You received $45.00' }));
    const res = await send('POST', '/api/emails/m1/suggestion', { version: 0 });
    expect(res.status).toBe(200);
    const s = (await res.json()) as { id: string; kind: string; status: string; draft: unknown; version: number };
    expect(s).toMatchObject({ kind: 'manual', status: 'pending', draft: { date: '2026-11-20', priceCents: 4500 } });
    const waiting = (await (await get('/api/emails?dismissed=false')).json()) as { items: unknown[] };
    expect(waiting.items).toEqual([]);
    // Repeating the call (a double click, an old version) answers with the same suggestion.
    const again = (await (await send('POST', '/api/emails/m1/suggestion', { version: 0 })).json()) as { id: string };
    expect(again.id).toBe(s.id);
    const detail = (await (await get(`/api/suggestions/${s.id}`)).json()) as { interactions: { action: string }[] };
    expect(detail.interactions.map((i) => i.action)).toEqual(['create']);
    const row = spendingRow({ description: 'Pal Person, dinner', priceCents: 4500 });
    const approved = await send('POST', `/api/suggestions/${s.id}/approve`, {
      version: s.version,
      operations: [{ type: 'append', tabKey: 'spending', row }],
    });
    expect(await approved.json()).toMatchObject({ status: 'published' });
    expect(t.stores.sheets.row('spending', 2)).toEqual(row);
    expect(t.stores.mail.resolveCalls).toEqual(['m1']);
    expect(t.logger.text()).not.toContain('You received'); // no email content in logs
  });

  it('Add to budget is refused for a dismissed or unknown email and a bad body', async () => {
    await t.stores.emails.create(email('m1', { disposition: 'unparsed', dismissedAt: '2026-11-20T10:00:00.000Z' }));
    const dismissed = await send('POST', '/api/emails/m1/suggestion', { version: 0 });
    expect(dismissed.status).toBe(409);
    expect(await dismissed.json()).toMatchObject({ error: { code: 'invalid_state' } });
    expect((await send('POST', '/api/emails/nope/suggestion', { version: 0 })).status).toBe(404);
    expect((await send('POST', '/api/emails/m1/suggestion', { version: -1 })).status).toBe(400);
    expect((await send('POST', '/api/emails/m1/suggestion', {})).status).toBe(400);
  });
});

describe('sync', () => {
  it('202 with a run ID, then 429 with Retry-After inside the cooldown', async () => {
    t.stores.meta.cursor = { historyId: '1' };
    const first = await send('POST', '/api/sync');
    expect(first.status).toBe(202);
    const { runId } = (await first.json()) as { runId: string };
    expect(t.stores.trigger.started).toEqual([runId]);
    t.clock.advance(60_000);
    const second = await send('POST', '/api/sync');
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBe('240');
    expect(await second.json()).toMatchObject({ error: { code: 'rate_limited', details: { retryAfterSeconds: 240 } } });
    const status = await (await get('/api/sync/status')).json();
    const requestedAt = new Date(t.clock.now().getTime() - 60_000).toISOString();
    expect(status).toMatchObject({ initialized: true, lastRequestedAt: requestedAt, pendingCount: 0 });
  });

  it('before sync:init → 409 invalid_state', async () => {
    const res = await send('POST', '/api/sync');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_state' } });
  });
});

describe('meta', () => {
  it('tab schemas with vocabularies', async () => {
    t.stores.sheets.type('spending', 2, spendingRow({ category: 'Food' }));
    const res = (await (await get('/api/meta/tabs')).json()) as {
      tabs: { tabKey: string; categories: string[]; methods: string[] }[];
    };
    expect(res.tabs.map((x) => x.tabKey)).toEqual(['spending', 'partner_spending', 'calcio', 'mfa_money']);
    expect(res.tabs[0]).toMatchObject({ categories: ['Food'], methods: ['Autograph Card', 'Venmo'] });
  });

  it('approves a suggestion with a Spending row and an MFA money row: both land in the sheet (issue #40)', async () => {
    const s = suggestion(1);
    await t.stores.suggestions.create(s);
    const mfa = {
      type: 'append',
      tabKey: 'mfa_money',
      row: {
        item: 'Corner Deli',
        date: '2026-11-20',
        priceCents: 3000,
        whoPaid: 'First Last',
        owesCents: [1000, 1000, null],
      },
    };
    const res = await send('POST', `/api/suggestions/${s.id}/approve`, {
      version: 0,
      operations: [...s.operations, mfa],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('published');
    expect(t.stores.sheets.row('mfa_money', 2)).toEqual(mfa.row);
  });

  it('refuses an MFA row without a payer, or with a fractional owes amount (validation_failed)', async () => {
    const s = suggestion(1);
    await t.stores.suggestions.create(s);
    const row = { item: 'x', date: '2026-11-20', priceCents: 300, whoPaid: '', owesCents: [100, 100, null] };
    for (const bad of [row, { ...row, whoPaid: 'First Last', owesCents: [1.5, 100, null] }]) {
      const res = await send('POST', `/api/suggestions/${s.id}/approve`, {
        version: 0,
        operations: [{ type: 'append', tabKey: 'mfa_money', row: bad }],
      });
      expect(res.status).toBe(400);
    }
    expect(t.stores.sheets.writes).toHaveLength(0);
  });

  it("the sheet's Category and Method dropdowns when it has them", async () => {
    t.stores.sheets.dropdowns.set('spending', { category: ['Groceries', 'Dining Out'], method: ['Cash'] });
    const res = (await (await get('/api/meta/tabs')).json()) as {
      tabs: { tabKey: string; categories: string[]; methods: string[] }[];
    };
    expect(res.tabs[0]).toMatchObject({ categories: ['Groceries', 'Dining Out'], methods: ['Cash'] });
  });
});

describe('logs', () => {
  it('never carry row content or the partner name', async () => {
    await t.stores.suggestions.create(suggestion(1));
    await send('POST', `/api/suggestions/${sid(1)}/approve`, { version: 0 });
    await get(`/api/suggestions/${sid(1)}/candidates`);
    expect(t.logger.text()).not.toMatch(/Corner Deli|Partner Name/);
  });
});
