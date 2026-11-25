/**
 * Live Gmail tests (`pnpm test:live`, LIVE_TESTS=1) against the budget inbox. READ-ONLY: the adapter is built with
 * `resolveAction: 'none'` whatever `.env` says, so `resolve` makes no request (CLAUDE.md rule 3: live tests always
 * `none`). Messages are decoded and validated, never
 * printed: assertions only compare booleans, counts and ID shapes.
 */
import { WrongMailboxError } from '@budget-helper/app-services';
import { DecodedMessage } from '@budget-helper/contracts';
import type { gmail_v1 } from '@googleapis/gmail';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGmailConfig, type GmailConfig } from '../config.js';
import { createGmailClient, GmailAdapter } from './gmail-adapter.js';
import { callGoogle } from './errors.js';
import { liveEnv } from './live-env.js';

const DAY_MS = 86_400_000;
let config: GmailConfig;
let client: gmail_v1.Gmail;
let gmail: GmailAdapter;

beforeAll(() => {
  config = loadGmailConfig(liveEnv());
  client = createGmailClient(config);
  gmail = new GmailAdapter({
    client,
    account: config.GMAIL_ACCOUNT,
    resolveAction: 'none',
  });
});

/** A search for a few real alerts to decode: mail from the known alert senders (INGEST_SENDERS) or the owner. */
function alertsQuery(): string {
  const env = liveEnv();
  const senders = [env.INGEST_SENDERS, env.SELF_EMAILS]
    .flatMap((v) => (v ?? '').split(','))
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  if (senders.length === 0) throw new Error('the live Gmail test needs INGEST_SENDERS or SELF_EMAILS in .env');
  return `{${[...new Set(senders)].map((s) => `from:${s}`).join(' ')}}`;
}

describe('Gmail adapter, live (budget inbox, read-only)', () => {
  it('the token is for GMAIL_ACCOUNT, and another expected account is refused', async () => {
    await expect(gmail.currentHistoryId()).resolves.toMatch(/^\d+$/);
    const wrong = new GmailAdapter({ client, account: 'someone@example.com', resolveAction: 'none' });
    await expect(wrong.currentHistoryId()).rejects.toBeInstanceOf(WrongMailboxError);
  });

  it('reads the current history ID and lists nothing new since it', async () => {
    const now = await gmail.currentHistoryId();
    expect(now).toMatch(/^\d+$/);
    const out = await gmail.listNewMessageIds({ historyId: now, fallbackSince: new Date() });
    expect(out.usedFallback).toBe(false);
    expect(BigInt(out.nextHistoryId) >= BigInt(now)).toBe(true);
  });

  it('falls back to listing all mail (Trash excluded) for an expired history ID', async () => {
    const out = await gmail.listNewMessageIds({ historyId: '1', fallbackSince: new Date(Date.now() - 60 * DAY_MS) });
    expect(out.usedFallback).toBe(true);
    expect(out.ids.every((id) => /^[0-9a-f]+$/.test(id))).toBe(true);
  }, 60_000);

  it('the listing search leaves out only `processed` mail (and lists everything while that label is missing)', async () => {
    // Owner decision D3: `-label:processed` is in the search in every mode, so it must not hide mail when the label
    // doesn't exist, and must hide exactly the labeled mail when it does. Read-only; compares IDs only. Mail that
    // arrives during the test is handled by the listing order; mail you trash (or a local `pnpm dev` labels) during
    // the few seconds it runs can make it fail: just re-run it.
    const since = new Date(Date.now() - 14 * DAY_MS);
    const search = async (extra: string): Promise<string[]> => {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const res = await callGoogle('gmail', 'live.list', () =>
          client.users.messages.list({
            userId: 'me',
            q: `-in:drafts ${extra}after:${Math.floor(since.getTime() / 1000)}`,
            maxResults: 500,
            ...(pageToken ? { pageToken } : {}),
          }),
        );
        for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
      return ids;
    };
    const labels = await callGoogle('gmail', 'live.labels', () => client.users.labels.list({ userId: 'me' }));
    const exists = (labels.data.labels ?? []).some((l) => l.name?.toLowerCase() === 'processed');
    if (!exists) {
      // Listed second, so mail arriving in between can only add to it.
      const all = await search('');
      const listed = new Set((await gmail.listMessageIdsSince(since)).ids);
      expect(all.every((id) => listed.has(id))).toBe(true);
    } else {
      // Listed first, so mail arriving in between is only in the plain listing.
      const listed = (await gmail.listMessageIdsSince(since)).ids;
      const labeled = new Set(await search('label:processed '));
      const all = await search('');
      const allSet = new Set(all);
      // Nothing labeled is listed, everything listed exists, and nothing unlabeled is missing.
      expect(listed.some((id) => labeled.has(id))).toBe(false);
      expect(listed.every((id) => allSet.has(id))).toBe(true);
      const listedSet = new Set(listed);
      const missing = all.filter((id) => !labeled.has(id) && !listedSet.has(id));
      // Only mail that arrived after the first listing may be missing from it (a handful at most).
      expect(missing.length).toBeLessThanOrEqual(5);
    }
  }, 60_000);

  it('decodes real ingest messages (the newest few, Trash included) into valid DecodedMessages', async () => {
    // Processed alerts are trashed by hand today, so the inbox itself may hold none: look in Trash too (read-only).
    // Through callGoogle: a raw client error would print `q`, which holds the real sender/self addresses.
    const res = await callGoogle('gmail', 'live.list', () =>
      client.users.messages.list({ userId: 'me', q: alertsQuery(), includeSpamTrash: true, maxResults: 5 }),
    );
    const ids = (res.data.messages ?? []).flatMap((m) => (m.id ? [m.id] : []));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const got = await gmail.getMessage(id);
      expect(got !== undefined && DecodedMessage.safeParse(got.message).success).toBe(true);
      expect(got !== undefined && (got.message.html !== undefined || got.message.text !== undefined)).toBe(true);
    }
  }, 60_000);

  it('returns undefined for a message ID that does not exist', async () => {
    // A well-formed ID (Gmail IDs are 64-bit hex; `ffff…` overflows and gets a 400 instead) that was never used.
    expect(await gmail.getMessage('1000000000000001')).toBeUndefined();
  });

  it('never resolves (labels or trashes) in live tests', async () => {
    expect(await gmail.resolve('1000000000000001')).toEqual({ status: 'disabled' });
  });
});
