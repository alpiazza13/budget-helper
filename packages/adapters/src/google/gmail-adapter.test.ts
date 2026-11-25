import { GoogleApiError, WrongMailboxError } from '@budget-helper/app-services';
import type { ResolveAction } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { loadGmailConfig } from '../config.js';
import { describeGoogleError } from './errors.js';
import { apiError, fakeGoogle, type FakeRoute } from './fake-google.js';
import { createGmailAdapter } from './gmail-adapter.js';

// Synthetic values only (CLAUDE.md rule 1).
const config = (action: ResolveAction = 'none') =>
  loadGmailConfig({
    GMAIL_ACCOUNT: 'budget-inbox@example.com',
    GMAIL_OAUTH_CLIENT_ID: 'client-id',
    GMAIL_OAUTH_CLIENT_SECRET: 'client-secret',
    GMAIL_REFRESH_TOKEN: 'refresh-token',
    GMAIL_RESOLVE_ACTION: action,
  });

const INBOX = 'budget-inbox@example.com';
/** `users.getProfile`: the mailbox check (and "now"). Every adapter's first real request is preceded by one. */
const profile = (historyId: string, emailAddress = INBOX): FakeRoute => ({
  path: /\/profile$/,
  body: { emailAddress, historyId },
});

const adapter = (routes: FakeRoute[], action: ResolveAction = 'none') => {
  const fake = fakeGoogle(routes);
  return { gmail: createGmailAdapter(config(action), { fetchImplementation: fake.fetch, retries: 0 }), ...fake };
};

const CRLF = '\r\n';
/** A multipart message: QP text in ISO-8859-1 + base64 HTML, an encoded-word subject, display names. */
const RAW = [
  'From: "Wells Fargo Alerts" <alerts@notify.wellsfargo.com>',
  'To: Budget Inbox <budget-inbox@example.com>',
  'Subject: =?UTF-8?B?WW91IG1hZGUgYSBwdXJjaGFzZSDigJMgY2Fmw6k=?=',
  'Date: Thu, 20 Nov 2026 22:30:00 -0500',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="outer"',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary="inner"',
  '',
  '--inner',
  'Content-Type: text/plain; charset=ISO-8859-1',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'You made a purchase of $12.50 at CAF=C9 PIZZA',
  '--inner',
  'Content-Type: text/html; charset=UTF-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('<p>You made a purchase of $12.50 at CAFÉ PIZZA</p>').toString('base64'),
  '--inner--',
  '--outer--',
  '',
].join(CRLF);

const rawMessage = (id: string, raw = RAW) => ({
  id,
  threadId: 'thread1',
  labelIds: ['INBOX', 'UNREAD'],
  historyId: '1005',
  internalDate: '1795233000000',
  raw: Buffer.from(raw).toString('base64url'),
});

describe('GmailAdapter', () => {
  it('reads the current history ID with a refresh-token access token', async () => {
    const { gmail, calls, tokenRequests } = adapter([profile('1234')]);
    expect(await gmail.currentHistoryId()).toBe('1234');
    expect(calls).toHaveLength(1);
    expect(tokenRequests[0]?.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-token' });
  });

  describe('mailbox check', () => {
    it('refuses a token for another mailbox before reading anything, without naming either address', async () => {
      const { gmail, calls } = adapter([profile('1', 'someone-else@example.com')]);
      const err: unknown = await gmail
        .listNewMessageIds({ historyId: '100', fallbackSince: new Date(0) })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WrongMailboxError);
      expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['profile']);
      expect((err as Error).message).not.toMatch(/@/);
    });

    it.each(['label', 'trash'] as const)('refuses before resolving (%s), too', async (action) => {
      const { gmail, calls } = adapter([profile('1', 'someone-else@example.com')], action);
      await expect(gmail.resolve('abc123')).rejects.toBeInstanceOf(WrongMailboxError);
      expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['profile']);
    });

    it('checks once per adapter, ignoring case', async () => {
      const { gmail, calls, pending } = adapter([
        profile('1', 'Budget-Inbox@Example.com'),
        { path: /\/history\?/, body: { historyId: '100' } },
        { path: /\/history\?/, body: { historyId: '100' } },
      ]);
      await gmail.listNewMessageIds({ historyId: '100', fallbackSince: new Date(0) });
      await gmail.listNewMessageIds({ historyId: '100', fallbackSince: new Date(0) });
      expect(calls.filter((c) => c.url.pathname.endsWith('/profile'))).toHaveLength(1);
      expect(pending).toEqual([]);
    });
  });

  describe('listNewMessageIds', () => {
    it('pages history.list: added messages oldest first, once each, without drafts, spam or trash', async () => {
      const { gmail, calls } = adapter([
        profile('1'),
        {
          path: /\/history\?(?!.*pageToken)/,
          body: {
            history: [
              { id: '101', messagesAdded: [{ message: { id: 'm1', labelIds: ['INBOX'] } }] },
              { id: '102', messagesAdded: [{ message: { id: 'd1', labelIds: ['DRAFT'] } }] },
              { id: '103', messagesAdded: [{ message: { id: 's1', labelIds: ['SPAM', 'UNREAD'] } }] },
              { id: '104', messagesAdded: [{ message: { id: 't1', labelIds: ['TRASH'] } }] },
              { id: '105' },
            ],
            nextPageToken: 'p2',
            historyId: '110',
          },
        },
        {
          path: /\/history\?.*pageToken=p2/,
          body: {
            history: [{ id: '104', messagesAdded: [{ message: { id: 'm2' } }, { message: { id: 'm1' } }] }],
            historyId: '120',
          },
        },
      ]);
      const out = await gmail.listNewMessageIds({ historyId: '100', fallbackSince: new Date(0) });
      // The cursor is the first page's history ID: mail arriving while paging is picked up next run, not skipped.
      expect(out).toEqual({ ids: ['m1', 'm2'], nextHistoryId: '110', usedFallback: false });
      // calls[0] is the mailbox check.
      const params = calls[1]?.url.searchParams;
      expect(params?.get('startHistoryId')).toBe('100');
      expect(params?.get('historyTypes')).toBe('messageAdded');
      expect(calls[2]?.url.searchParams.get('startHistoryId')).toBe('100');
    });

    it('keeps the cursor when nothing happened', async () => {
      const { gmail } = adapter([profile('1'), { path: /\/history\?/, body: { historyId: '100' } }]);
      expect(await gmail.listNewMessageIds({ historyId: '100', fallbackSince: new Date(0) })).toEqual({
        ids: [],
        nextHistoryId: '100',
        usedFallback: false,
      });
    });

    it('falls back to listing all mail when the history has expired (404), reading "now" first', async () => {
      const since = new Date('2026-11-20T15:00:00.000Z');
      const { gmail, calls } = adapter([
        profile('1'),
        { path: /\/history\?/, status: 404, body: apiError(404, 'NOT_FOUND', 'Requested entity was not found.') },
        profile('5000'),
        {
          path: /\/messages\?(?!.*pageToken)/,
          body: { messages: [{ id: 'new2' }, { id: 'new1' }], nextPageToken: 't' },
        },
        { path: /\/messages\?.*pageToken=t/, body: { messages: [{ id: 'old1' }] } },
      ]);
      const out = await gmail.listNewMessageIds({ historyId: '100', fallbackSince: since });
      expect(out).toEqual({ ids: ['old1', 'new1', 'new2'], nextHistoryId: '5000', usedFallback: true });
      // Mailbox check, history (404), "now", then the search.
      expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual([
        'profile',
        'history',
        'profile',
        'messages',
        'messages',
      ]);
      // Every message except drafts (messages.list leaves out Spam and Trash itself): sync stores all mail.
      // Resolved mail labeled `processed` is left out in every mode (owner decision D3), like trashed mail.
      expect(calls[3]?.url.searchParams.get('q')).toBe(`-in:drafts -label:processed after:${since.getTime() / 1000}`);
    });

    it('lists all mail since a date (sync:init --since), "now" read before listing', async () => {
      const since = new Date('2026-11-01T04:00:00.000Z');
      const { gmail, calls } = adapter([
        profile('1'),
        profile('7000'),
        { path: /\/messages\?/, body: { messages: [{ id: 'b' }, { id: 'a' }] } },
      ]);
      expect(await gmail.listMessageIdsSince(since)).toEqual({ ids: ['a', 'b'], nextHistoryId: '7000' });
      expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['profile', 'profile', 'messages']);
      expect(calls[2]?.url.searchParams.get('q')).toMatch(new RegExp(` after:${since.getTime() / 1000}$`));
    });

    it('treats a 404 on a later history page as an error, not an expired cursor', async () => {
      const { gmail } = adapter([
        profile('1'),
        { path: /\/history\?(?!.*pageToken)/, body: { history: [], nextPageToken: 'p2', historyId: '1' } },
        { path: /\/history\?.*pageToken/, status: 404, body: apiError(404, 'NOT_FOUND', 'gone') },
      ]);
      await expect(gmail.listNewMessageIds({ historyId: '1', fallbackSince: new Date(0) })).rejects.toMatchObject({
        name: 'GoogleApiError',
        status: 404,
      });
    });
  });

  describe('getMessage', () => {
    it('fetches the raw message and decodes MIME like the fixtures', async () => {
      const { gmail, calls } = adapter([profile('1'), { path: /\/messages\/abc123\?/, body: rawMessage('abc123') }]);
      const got = await gmail.getMessage('abc123');
      expect(calls[1]?.url.searchParams.get('format')).toBe('raw');
      expect(got).toEqual({
        threadId: 'thread1',
        historyId: '1005',
        labelIds: ['INBOX', 'UNREAD'],
        message: {
          id: 'abc123',
          internalDate: 1795233000000,
          from: 'Wells Fargo Alerts <alerts@notify.wellsfargo.com>',
          to: 'Budget Inbox <budget-inbox@example.com>',
          subject: 'You made a purchase – café',
          date: 'Thu, 20 Nov 2026 22:30:00 -0500',
          text: 'You made a purchase of $12.50 at CAFÉ PIZZA',
          html: '<p>You made a purchase of $12.50 at CAFÉ PIZZA</p>',
        },
      });
    });

    it('decodes a single-part message without a To header', async () => {
      const raw = ['From: you@example.com', 'Subject: calcio update', '', 'Yesterday, 45 minutes', ''].join(CRLF);
      const { gmail } = adapter([profile('1'), { path: /\/messages\/m1\?/, body: rawMessage('m1', raw) }]);
      const got = await gmail.getMessage('m1');
      expect(got?.message).toEqual({
        id: 'm1',
        internalDate: 1795233000000,
        from: 'you@example.com',
        subject: 'calcio update',
        text: 'Yesterday, 45 minutes\n',
      });
    });

    it('returns undefined for a message that no longer exists', async () => {
      const { gmail } = adapter([
        profile('1'),
        { path: /\/messages\/gone1\?/, status: 404, body: apiError(404, 'NOT_FOUND', 'x') },
      ]);
      expect(await gmail.getMessage('gone1')).toBeUndefined();
    });

    it('rejects an ID that cannot be a Gmail message ID without calling Gmail', async () => {
      const { gmail, calls } = adapter([]);
      await expect(gmail.getMessage('../profile')).rejects.toThrow('not a Gmail message ID');
      expect(calls).toHaveLength(0);
    });
  });

  describe('resolve', () => {
    const labels = (list: { id: string; name: string }[]): FakeRoute => ({
      method: 'GET',
      path: /\/labels$/,
      body: { labels: list },
    });
    const modify = (id = 'abc123', status = 200): FakeRoute => ({
      method: 'POST',
      path: new RegExp(`/messages/${id}/modify$`),
      status,
      body: status === 200 ? { id } : apiError(status, 'NOT_FOUND', 'x'),
    });
    const SYSTEM = [
      { id: 'INBOX', name: 'INBOX' },
      { id: 'UNREAD', name: 'UNREAD' },
    ];

    it('none: makes no request at all (not even a token or mailbox check)', async () => {
      const { gmail, calls, tokenRequests } = adapter([]);
      expect(gmail.resolveAction).toBe('none');
      expect(await gmail.resolve('abc123')).toEqual({ status: 'disabled' });
      expect(calls).toHaveLength(0);
      expect(tokenRequests).toHaveLength(0);
    });

    it('trash: moves one message (never the thread) to Trash', async () => {
      const { gmail, calls } = adapter(
        [profile('1'), { method: 'POST', path: /\/messages\/abc123\/trash$/, body: { id: 'abc123' } }],
        'trash',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'resolved', action: 'trash' });
      expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
        'GET /gmail/v1/users/me/profile',
        'POST /gmail/v1/users/me/messages/abc123/trash',
      ]);
    });

    it('trash: reports a message that is already gone', async () => {
      const { gmail } = adapter(
        [profile('1'), { method: 'POST', path: /\/trash$/, status: 404, body: apiError(404, 'NOT_FOUND', 'x') }],
        'trash',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'not_found' });
    });

    it('label: one modify adds the existing label (any case) and removes UNREAD; the ID is looked up once', async () => {
      const { gmail, calls } = adapter(
        [profile('1'), labels([...SYSTEM, { id: 'Label_7', name: 'Processed' }]), modify('abc123'), modify('def456')],
        'label',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'resolved', action: 'label' });
      expect(await gmail.resolve('def456')).toEqual({ status: 'resolved', action: 'label' });
      expect(calls.map((c) => `${c.method} ${c.url.pathname.replace('/gmail/v1/users/me', '')}`)).toEqual([
        'GET /profile',
        'GET /labels',
        'POST /messages/abc123/modify',
        'POST /messages/def456/modify',
      ]);
      expect(calls[2]?.body).toEqual({ addLabelIds: ['Label_7'], removeLabelIds: ['UNREAD'] });
      // Never the thread, never trash.
      expect(calls.some((c) => /\/threads\/|\/trash$/.test(c.url.pathname))).toBe(false);
    });

    it('label: creates the label when it is missing', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels(SYSTEM),
          { method: 'POST', path: /\/labels$/, body: { id: 'Label_9', name: 'processed' } },
          modify(),
        ],
        'label',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'resolved', action: 'label' });
      expect(calls[2]?.body).toMatchObject({ name: 'processed' });
      expect(calls[3]?.body).toEqual({ addLabelIds: ['Label_9'], removeLabelIds: ['UNREAD'] });
    });

    it('label: a create that loses a race (409) lists again instead of failing', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels(SYSTEM),
          { method: 'POST', path: /\/labels$/, status: 409, body: apiError(409, 'ALREADY_EXISTS', 'exists') },
          labels([...SYSTEM, { id: 'Label_3', name: 'processed' }]),
          modify(),
        ],
        'label',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'resolved', action: 'label' });
      expect(calls.at(-1)?.body).toEqual({ addLabelIds: ['Label_3'], removeLabelIds: ['UNREAD'] });
    });

    it('label: any other create failure is an error, and nothing is modified', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels(SYSTEM),
          { method: 'POST', path: /\/labels$/, status: 403, body: apiError(403, 'PERMISSION_DENIED', 'no') },
        ],
        'label',
      );
      await expect(gmail.resolve('abc123')).rejects.toBeInstanceOf(GoogleApiError);
      expect(calls.some((c) => c.url.pathname.endsWith('/modify'))).toBe(false);
    });

    it('label: a cached ID that went stale (400) is looked up again and the modify retried once', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels([{ id: 'Label_old', name: 'processed' }]),
          modify('a1'),
          // The owner deleted and recreated the label: the old ID is refused.
          {
            method: 'POST',
            path: /\/messages\/b2\/modify$/,
            status: 400,
            body: apiError(400, 'INVALID_ARGUMENT', 'Invalid label'),
          },
          labels([{ id: 'Label_new', name: 'processed' }]),
          modify('b2'),
        ],
        'label',
      );
      expect(await gmail.resolve('a1')).toEqual({ status: 'resolved', action: 'label' });
      expect(await gmail.resolve('b2')).toEqual({ status: 'resolved', action: 'label' });
      expect(calls.at(-1)?.body).toEqual({ addLabelIds: ['Label_new'], removeLabelIds: ['UNREAD'] });
    });

    it('label: a 404 with a cached ID is checked with a fresh ID before saying the message is gone', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels([{ id: 'Label_7', name: 'processed' }]),
          modify('a1'),
          modify('b2', 404),
          labels([{ id: 'Label_7', name: 'processed' }]),
          modify('b2', 404),
        ],
        'label',
      );
      await gmail.resolve('a1');
      expect(await gmail.resolve('b2')).toEqual({ status: 'not_found' });
      expect(calls.filter((c) => c.url.pathname.endsWith('/labels'))).toHaveLength(2);
    });

    it('label: a 400 with a freshly looked-up ID is an error, not retried', async () => {
      const { gmail, calls } = adapter(
        [
          profile('1'),
          labels([{ id: 'Label_7', name: 'processed' }]),
          { method: 'POST', path: /\/modify$/, status: 400, body: apiError(400, 'INVALID_ARGUMENT', 'x') },
        ],
        'label',
      );
      await expect(gmail.resolve('abc123')).rejects.toBeInstanceOf(GoogleApiError);
      expect(calls.filter((c) => c.url.pathname.endsWith('/modify'))).toHaveLength(1);
    });

    it('label: reports a message that is already gone', async () => {
      const { gmail } = adapter(
        [profile('1'), labels([{ id: 'Label_7', name: 'processed' }]), modify('abc123', 404)],
        'label',
      );
      expect(await gmail.resolve('abc123')).toEqual({ status: 'not_found' });
    });

    it.each(['none', 'label', 'trash'] as const)('%s: refuses an ID that is not a Gmail message ID', async (a) => {
      const { gmail, calls } = adapter([], a);
      await expect(gmail.resolve('../labels')).rejects.toThrow('not a Gmail message ID');
      expect(calls).toHaveLength(0);
    });
  });

  it('retries a rate-limited request', async () => {
    const fake = fakeGoogle([
      { path: /\/profile$/, status: 429, body: apiError(429, 'RESOURCE_EXHAUSTED', 'slow down') },
      profile('77'),
    ]);
    const gmail = createGmailAdapter(config(), { fetchImplementation: fake.fetch, retries: 1 });
    expect(await gmail.currentHistoryId()).toBe('77');
    expect(fake.calls).toHaveLength(2);
  });

  it('errors carry only the status and Google’s code, never its message or the request', async () => {
    const { gmail } = adapter([
      { path: /\/profile$/, status: 403, body: apiError(403, 'PERMISSION_DENIED', 'Sentinel private detail') },
    ]);
    const err: unknown = await gmail.currentHistoryId().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ api: 'gmail', operation: 'getProfile', status: 403, reason: 'PERMISSION_DENIED' });
    expect((err as Error).message).toBe('gmail getProfile failed: HTTP 403 PERMISSION_DENIED');
    expect((err as Error).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toMatch(/Sentinel|token|googleapis/);
  });
});

describe('describeGoogleError', () => {
  const withData = (status: number, data: unknown) => ({ status, response: { status, data } });
  it('keeps known OAuth errors and upper-case codes only', () => {
    expect(describeGoogleError(withData(400, { error: 'invalid_grant', error_description: 'x' }))).toEqual({
      status: 400,
      reason: 'invalid_grant',
    });
    expect(describeGoogleError({ code: 'ECONNRESET' })).toEqual({ status: undefined, reason: 'ECONNRESET' });
    // A lower-case word that isn't an OAuth error could be a name or a tab title.
    expect(describeGoogleError(withData(400, { error: 'sentinelname' })).reason).toBeUndefined();
    expect(describeGoogleError(withData(400, { error: { status: 'Free text here' } })).reason).toBeUndefined();
  });
});
