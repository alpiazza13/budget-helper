/**
 * Gmail adapter (`MailPort`, DESIGN §6 step 1 and §11, ARCHITECTURE §6.2) for the budget inbox, authorized with the
 * OAuth refresh token from `pnpm gmail:authorize` (scope `gmail.modify`: no permanent deletes are possible).
 *
 * - New mail: `history.list` from the stored history ID, all pages. If Gmail no longer has that history (404, after
 *   about a week), `messages.list` of all mail (Spam, Trash and drafts excluded) since the caller's last success.
 * - Content: `messages.get(format=raw)`, decoded like the fixtures (`mime.ts`, ADR-0016).
 * - Resolve (`GMAIL_RESOLVE_ACTION`, DESIGN §11, ADR-0023): one message at a time, never the thread. `none` makes no
 *   request; `label` adds the `processed` label and removes `UNREAD` in one `messages.modify`; `trash` is
 *   `messages.trash` (never a permanent delete).
 * - Mailbox check: before the first real request, the token's mailbox must be `GMAIL_ACCOUNT`.
 *
 * Never logs: message IDs are returned to the caller, which may log them; content never leaves as an error.
 */
import type { FetchedMessage, MailPort, NewMessageIds, ResolveResult } from '@budget-helper/app-services';
import { GoogleApiError, WrongMailboxError } from '@budget-helper/app-services';
import type { ResolveAction } from '@budget-helper/contracts';
import { gmail, type gmail_v1 } from '@googleapis/gmail';
import { OAuth2Client } from 'google-auth-library';
import type { GmailConfig } from '../config.js';
import { authOptions, callGoogle, callGoogleOr404, clientOptions, type GoogleClientOptions } from './errors.js';
import { decodeRawMessage } from './mime.js';

const PAGE_SIZE = 500;
/** Gmail message IDs are hex; anything else would never come from Gmail and isn't sent back to it. */
const MESSAGE_ID = /^[A-Za-z0-9]{1,64}$/;
/** History entries with these labels are never new mail to ingest (matches `messages.list`'s defaults). */
const SKIPPED_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

export interface GmailAdapterOptions {
  client: gmail_v1.Gmail;
  /**
   * `GMAIL_ACCOUNT`: the budget inbox. Before its first request each adapter checks the token is for this mailbox
   * (`WrongMailboxError` otherwise), so a refresh token from the wrong account can't read or trash its mail.
   */
  account: string;
  /** `GMAIL_RESOLVE_ACTION`. Under `none`, `resolve` makes no request. */
  resolveAction: ResolveAction;
}

/** The label `resolve` applies under `label` (owner decision D2: fixed, not configurable). */
export const PROCESSED_LABEL = 'processed';

/**
 * The listing search: every message (sync stores all of them, ADR-0018) except drafts and mail already labeled
 * `processed`. `messages.list` already leaves out Spam and Trash. So resolved mail never comes back in a listing,
 * whichever action resolved it (owner decision D3: in every mode, so it stays right after a `label` → `trash`
 * switch; harmless when the label doesn't exist).
 */
export const LISTING_QUERY = `-in:drafts -label:${PROCESSED_LABEL}`;

function assertMessageId(id: string): void {
  if (!MESSAGE_ID.test(id)) throw new Error('not a Gmail message ID');
}

export class GmailAdapter implements MailPort {
  private readonly users: gmail_v1.Resource$Users;
  /** Set once the token's mailbox matched `account` (one check per adapter, i.e. per run). */
  private verified = false;
  /** The `processed` label's ID, once found or created (one lookup per adapter). */
  private processedLabelId: string | undefined;

  constructor(private readonly opts: GmailAdapterOptions) {
    this.users = opts.client.users;
  }

  get resolveAction(): ResolveAction {
    return this.opts.resolveAction;
  }

  /** The mailbox's current history ID, after checking the token is for `account`. */
  private async profile(): Promise<string> {
    const res = await callGoogle('gmail', 'getProfile', () => this.users.getProfile({ userId: 'me' }));
    const address = res.data.emailAddress?.trim().toLowerCase();
    if (address !== this.opts.account.trim().toLowerCase()) throw new WrongMailboxError();
    this.verified = true;
    const id = res.data.historyId;
    if (!id) throw new GoogleApiError('gmail', 'getProfile', res.status, 'MISSING_HISTORY_ID');
    return id;
  }

  private async ensureMailbox(): Promise<void> {
    if (!this.verified) await this.profile();
  }

  async currentHistoryId(): Promise<string> {
    return this.profile();
  }

  async listNewMessageIds(input: { historyId: string; fallbackSince: Date }): Promise<NewMessageIds> {
    await this.ensureMailbox();
    const fromHistory = await this.listHistory(input.historyId);
    if (fromHistory) return { ...fromHistory, usedFallback: false };
    return { ...(await this.listMessageIdsSince(input.fallbackSince)), usedFallback: true };
  }

  async listMessageIdsSince(since: Date): Promise<Omit<NewMessageIds, 'usedFallback'>> {
    await this.ensureMailbox();
    // Read "now" BEFORE listing: a message arriving during the listing is then also in the next run's history,
    // instead of being missed between the list and the new cursor (stored messages are skipped, so overlap is fine).
    const nextHistoryId = await this.currentHistoryId();
    const ids = await this.listByQuery(since);
    return { ids, nextHistoryId };
  }

  /** All `messageAdded` IDs since `startHistoryId`, oldest first; `undefined` if that history has expired (404). */
  private async listHistory(startHistoryId: string): Promise<Omit<NewMessageIds, 'usedFallback'> | undefined> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    // The cursor to store is the FIRST page's historyId (the mailbox's "now" when listing began). A later page's is
    // newer and could skip a message that arrived mid-listing on a page we never saw; overlap is harmless.
    let first: string | undefined;
    do {
      const res = await callGoogleOr404('gmail', 'history.list', () =>
        this.users.history.list({
          userId: 'me',
          startHistoryId,
          historyTypes: ['messageAdded'],
          maxResults: PAGE_SIZE,
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      // Only the first page can be a "history expired" 404; a 404 on a later page is a real error.
      if (!res) {
        if (pageToken === undefined) return undefined;
        throw new GoogleApiError('gmail', 'history.list', 404, 'NOT_FOUND');
      }
      for (const h of res.data.history ?? []) {
        for (const added of h.messagesAdded ?? []) {
          const m = added.message;
          // Same mail as the fallback query sees: drafts (a new ID on every save) aren't received mail, Spam is
          // where a forged "bank" alert would land, and Trash holds mail already dealt with.
          if (m?.id && !m.labelIds?.some((l) => SKIPPED_LABELS.has(l))) ids.add(m.id);
        }
      }
      first ??= res.data.historyId ?? undefined;
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    // With no changes Gmail still returns the current historyId; fall back to the start if it ever doesn't.
    return { ids: [...ids], nextHistoryId: first ?? startHistoryId };
  }

  /** Messages received after `since`, oldest first. Gmail's `after:` takes epoch seconds (no zone). */
  private async listByQuery(since: Date): Promise<string[]> {
    const seconds = Math.floor(since.getTime() / 1000);
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('fallbackSince must be a valid date');
    const q = `${LISTING_QUERY} after:${seconds}`;
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const res = await callGoogle('gmail', 'messages.list', () =>
        this.users.messages.list({ userId: 'me', q, maxResults: PAGE_SIZE, ...(pageToken ? { pageToken } : {}) }),
      );
      for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    // messages.list is newest first.
    return [...new Set(ids)].reverse();
  }

  async getMessage(id: string): Promise<FetchedMessage | undefined> {
    assertMessageId(id);
    await this.ensureMailbox();
    const res = await callGoogleOr404('gmail', 'messages.get', () =>
      this.users.messages.get({ userId: 'me', id, format: 'raw' }),
    );
    if (!res) return undefined;
    const { raw, threadId, internalDate, historyId, labelIds } = res.data;
    const received = Number(internalDate);
    if (!raw || !threadId || !Number.isSafeInteger(received)) {
      throw new GoogleApiError('gmail', 'messages.get', res.status, 'INCOMPLETE_MESSAGE');
    }
    const message = await decodeRawMessage(Buffer.from(raw, 'base64url'), id, received);
    return { message, threadId, ...(historyId ? { historyId } : {}), labelIds: labelIds ?? [] };
  }

  async resolve(id: string): Promise<ResolveResult> {
    assertMessageId(id);
    const action = this.opts.resolveAction;
    if (action === 'none') return { status: 'disabled' };
    await this.ensureMailbox();
    if (action === 'trash') {
      const res = await callGoogleOr404('gmail', 'messages.trash', () =>
        this.users.messages.trash({ userId: 'me', id }),
      );
      return res ? { status: 'resolved', action } : { status: 'not_found' };
    }
    const cached = this.processedLabelId !== undefined;
    try {
      const first = await this.modify(id, await this.processedLabel());
      // A 404 with a cached label ID may mean the label is gone, not the message: check again with a fresh ID.
      if (first || !cached) return first ? { status: 'resolved', action } : { status: 'not_found' };
    } catch (e) {
      // A 400 with a cached ID: the label was deleted or recreated since it was looked up (the API process and a warm
      // Lambda keep one adapter). Anything else, or a fresh ID, is a real failure.
      if (!cached || !(e instanceof GoogleApiError) || e.status !== 400) throw e;
    }
    this.processedLabelId = undefined;
    const retried = await this.modify(id, await this.processedLabel());
    return retried ? { status: 'resolved', action } : { status: 'not_found' };
  }

  /** One request: the label and "read" together, so an email is never half-done. `undefined`: no such message. */
  private modify(id: string, labelId: string) {
    return callGoogleOr404('gmail', 'messages.modify', () =>
      this.users.messages.modify({
        userId: 'me',
        id,
        requestBody: { addLabelIds: [labelId], removeLabelIds: ['UNREAD'] },
      }),
    );
  }

  /**
   * The `processed` label's ID: found by name (case-insensitively, so an existing `Processed` is the same label), or
   * created. If another process created it meanwhile, `labels.create` answers 409 and the list is read again.
   */
  private async processedLabel(): Promise<string> {
    if (this.processedLabelId !== undefined) return this.processedLabelId;
    let id = await this.findProcessedLabel();
    if (id === undefined) {
      try {
        const res = await callGoogle('gmail', 'labels.create', () =>
          this.users.labels.create({
            userId: 'me',
            requestBody: { name: PROCESSED_LABEL, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
          }),
        );
        id = res.data.id ?? undefined;
        if (id === undefined) throw new GoogleApiError('gmail', 'labels.create', res.status, 'MISSING_LABEL_ID');
      } catch (e) {
        if (!(e instanceof GoogleApiError) || e.status !== 409) throw e;
        id = await this.findProcessedLabel();
        // Created by someone else, yet still not listed: say so rather than "no response".
        if (id === undefined) throw new GoogleApiError('gmail', 'labels.list', 200, 'LABEL_NOT_LISTED_AFTER_409');
      }
    }
    this.processedLabelId = id;
    return id;
  }

  private async findProcessedLabel(): Promise<string | undefined> {
    const res = await callGoogle('gmail', 'labels.list', () => this.users.labels.list({ userId: 'me' }));
    const label = (res.data.labels ?? []).find((l) => l.name?.toLowerCase() === PROCESSED_LABEL);
    return label?.id ?? undefined;
  }
}

/** A Gmail client for the budget inbox, authorized with its refresh token. */
export function createGmailClient(
  config: Pick<GmailConfig, 'GMAIL_OAUTH_CLIENT_ID' | 'GMAIL_OAUTH_CLIENT_SECRET' | 'GMAIL_REFRESH_TOKEN'>,
  opts: GoogleClientOptions = {},
): gmail_v1.Gmail {
  const auth = new OAuth2Client({
    clientId: config.GMAIL_OAUTH_CLIENT_ID,
    clientSecret: config.GMAIL_OAUTH_CLIENT_SECRET,
    ...authOptions(opts),
  });
  auth.setCredentials({ refresh_token: config.GMAIL_REFRESH_TOKEN });
  return gmail({ version: 'v1', auth, ...clientOptions(opts) });
}

/** The Gmail adapter for the budget inbox, from config. */
export function createGmailAdapter(config: GmailConfig, opts: GoogleClientOptions = {}): GmailAdapter {
  return new GmailAdapter({
    client: createGmailClient(config, opts),
    account: config.GMAIL_ACCOUNT,
    resolveAction: config.GMAIL_RESOLVE_ACTION,
  });
}
