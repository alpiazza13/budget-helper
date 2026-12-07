/**
 * ReviewService: everything the review screens do besides publishing (ARCHITECTURE §5): list and view suggestions
 * and emails, edit, pick a reimbursement's row, reject, dismiss, the candidate rows, tab metadata, rules, and
 * "Sync now". Every change is a versioned update (DESIGN §10) and writes an Interaction; refusals are
 * `ServiceError`s with fixed messages.
 */
import {
  isSpendingTab,
  Operation,
  RULES_VERSIONS_LIMIT,
  type EmailDisposition,
  type Interaction,
  type ParsingRules,
  type RawFormat,
  type SourceEmail,
  type SpendingTabKey,
  type Suggestion,
  type SuggestionStatus,
  type SyncStatus,
  type TabKey,
  type TabMeta,
  type User,
} from '@budget-helper/contracts';
import {
  CANDIDATE_SCAN_ROWS,
  TABS,
  manualDraft,
  pickRow,
  publishProblems,
  rankCandidates,
  tabHeaders,
  withStoredRowRefs,
  type CardRoutes,
  type RankedCandidate,
} from '@budget-helper/domain';
import { logResolveResult, resolveSourceEmails } from './email-resolve.js';
import { emailBlobKeys } from './blob-keys.js';
import type { MailPort, SheetPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import {
  AlreadyExistsError,
  NotFoundError,
  VersionConflictError,
  type BlobPort,
  type Clock,
  type EmailListFilter,
  type EmailsRepo,
  type InteractionsRepo,
  type MetaRepo,
  type Page,
  type PageRequest,
  type RulesRepo,
  type SuggestionListFilter,
  type SuggestionsRepo,
} from './ports/persistence.js';
import type { SyncTrigger } from './ports/sync-trigger.js';
import { manualSuggestionIdFor } from './suggestion-id.js';
import { ServiceError, notFound, versionConflict } from './service-error.js';
import { describeError } from './sync-service.js';
import { loadTabLists } from './tab-lists.js';
import { loadCalcioLocations } from './calcio-locations.js';
import { loadGroceryStores } from './grocery-stores.js';

/** "Sync now" is refused if a run or request started less than this long ago (owner decision, Stage 5b). */
export const SYNC_COOLDOWN_MS = 5 * 60_000;
/** Pending suggestions counted for the sync status (a count past this shows as this). */
export const MAX_PENDING_COUNT = 1000;

export interface ReviewDeps {
  suggestions: SuggestionsRepo;
  emails: EmailsRepo;
  interactions: InteractionsRepo;
  rules: RulesRepo;
  meta: MetaRepo;
  blobs: BlobPort;
  /** One adapter per request (header cache). Read-only here. */
  sheets: Pick<
    SheetPort,
    'mfaOwesHeaders' | 'readRows' | 'findNextEmptyRow' | 'readCategoryVocab' | 'readDropdownLists' | 'readGroceryStores'
  >;
  mail: Pick<MailPort, 'resolve' | 'resolveAction'>;
  syncTrigger: SyncTrigger;
  clock: Clock;
  logger: Logger;
  newId: () => string;
}

export interface ReviewSettings {
  /** Partner name variants (`PARTNER_NAMES`), for candidate ranking only. Never returned or logged. */
  partnerNames: readonly string[];
  cardRoutes: CardRoutes;
  /** `GMAIL_ACCOUNT`, returned by `syncStatus` for "Open in Gmail" links. Never logged. */
  gmailAccount: string;
  /**
   * `PARTNER_REVIEW_LABEL` (or `DEFAULT_PARTNER_REVIEW_LABEL`), returned by `syncStatus` for the web app. May contain
   * the partner's name: never logged.
   */
  partnerReviewLabel: string;
  /**
   * `PARTNER_TAB_LABEL` (or `DEFAULT_PARTNER_TAB_LABEL`): the `partner_spending` tab's name, returned by `syncStatus`
   * for the web app. May contain the partner's name: never logged.
   */
  partnerTabLabel: string;
}

export interface SuggestionView {
  suggestion: Suggestion;
  emails: SourceEmail[];
  missingMessageIds: string[];
  interactions: Interaction[];
}

export interface AdjustCandidates {
  opIndex: number;
  tabKey: SpendingTabKey;
  candidates: RankedCandidate[];
}

export class ReviewService {
  constructor(
    private readonly deps: ReviewDeps,
    private readonly settings: ReviewSettings,
  ) {}

  // ---------- suggestions ----------

  /** Newest `createdAt` first (the `byStatus` index; IDs sort by email time, not creation time). */
  listSuggestions(
    status: SuggestionStatus,
    page: PageRequest,
    filter: SuggestionListFilter = {},
  ): Promise<Page<Suggestion>> {
    return this.deps.suggestions.listByStatus(status, page, filter);
  }

  async viewSuggestion(id: string): Promise<SuggestionView> {
    const suggestion = await this.getSuggestion(id);
    const emails: SourceEmail[] = [];
    const missingMessageIds: string[] = [];
    for (const m of suggestion.sourceMessageIds) {
      const e = await this.deps.emails.get(m);
      if (e) emails.push(e);
      else missingMessageIds.push(m);
    }
    const interactions = await this.deps.interactions.listForSuggestion(id);
    return { suggestion, emails, missingMessageIds, interactions };
  }

  /** Replace the operations of a pending suggestion. */
  async edit(id: string, version: number, operations: readonly Operation[], user: User): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending') throw invalidState(s.status, 'edited');
    // An adjust's row comes only from pick-row (the sheet), never from the edit (D2).
    const edited = withStoredRowRefs(
      s.operations,
      operations.map((op) => Operation.parse(op)),
    );
    const next = { ...s, operations: edited, updatedAt: this.now() };
    const stored = await this.update(next, s.version);
    await this.audit('edit', s, stored, user);
    return stored;
  }

  /**
   * Point an adjust at a sheet row: the row is read here, so the snapshot is the sheet's, not the browser's (owner
   * decision D2). Also allowed on `publish_failed` (after `row_moved`), for an adjust not yet done; then `retry`.
   */
  async pickRow(id: string, version: number, opIndex: number, rowNumber: number, user: User): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending' && s.status !== 'publish_failed') throw invalidState(s.status, 'changed');
    const op = s.operations[opIndex];
    if (op?.type !== 'adjust') throw validation('not_an_adjust');
    // Done, or stopped mid-write (the price may already be reduced): re-picking would snapshot the reduced price and
    // subtract again. Retry resolves a `writing` adjust.
    const st = s.opStatus.find((o) => o.index === opIndex)?.state;
    if (st === 'done' || st === 'writing') throw validation(st === 'done' ? 'already_published' : 'write_unfinished');
    const [read] = await this.deps.sheets.readRows(op.tabKey, { fromRow: rowNumber, toRow: rowNumber });
    if (read?.rowNumber !== rowNumber || !read.result.ok) throw validation('row_empty_or_unreadable');
    const result = pickRow(s, opIndex, rowNumber, read.result.row);
    if (!result.ok) throw validation(result.code);
    // Say so now rather than at approve: the row's price is smaller than the reimbursement.
    const picked = result.operations[opIndex];
    if (picked && publishProblems([picked]).some((p) => p.code === 'adjust_below_zero'))
      throw validation('adjust_below_zero');
    // A `writing` append (the payer's provisional row) keeps its provisional content, so a retry can recognise what it
    // may have written; if that write didn't land, the retry writes the provisional row, not the copied original.
    // Operations already written (`done`) or maybe written (`writing`) stay exactly as they are: a retry skips the
    // first and must recognise the second's row by its content.
    const started = new Set(s.opStatus.filter((o) => o.state === 'done' || o.state === 'writing').map((o) => o.index));
    const operations = result.operations.map((o, i) => (started.has(i) ? (s.operations[i] ?? o) : o));
    const stored = await this.update({ ...s, operations, updatedAt: this.now() }, s.version);
    await this.audit('edit', s, stored, user, `picked row ${rowNumber} for operation ${opIndex}`);
    return stored;
  }

  /** Reject a pending or failed suggestion; its emails are resolved once everything from them is resolved. */
  async reject(id: string, version: number, user: User, note?: string): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending' && s.status !== 'publish_failed') throw invalidState(s.status, 'rejected');
    const stored = await this.update({ ...s, status: 'rejected', updatedAt: this.now() }, s.version);
    await this.audit('reject', s, stored, user, note);
    await resolveSourceEmails(this.deps, stored);
    return stored;
  }

  /**
   * Flag a pending suggestion "Ask partner" (item 4 before Stage 8, ADR-0026), with an optional question. Flagging an
   * already flagged one replaces the question. The question is the Interaction's note; it is never logged.
   */
  async askPartner(id: string, version: number, user: User, question?: string): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending') throw invalidState(s.status, 'flagged');
    const askPartner = { at: this.now(), by: user.email, ...(question === undefined ? {} : { question }) };
    const stored = await this.update({ ...s, askPartner, updatedAt: this.now() }, s.version);
    await this.audit('ask_partner', s, stored, user, question);
    return stored;
  }

  /** Clear the flag and hand the suggestion back, with an optional reply. It stays pending. */
  async answerPartner(id: string, version: number, user: User, note?: string): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending') throw invalidState(s.status, 'handed back');
    if (s.askPartner === undefined) {
      throw new ServiceError('invalid_state', 'This suggestion isn’t flagged.', { status: s.status });
    }
    const next: Suggestion = { ...s, updatedAt: this.now() };
    delete next.askPartner;
    const stored = await this.update(next, s.version);
    await this.audit('answer_partner', s, stored, user, note);
    return stored;
  }

  /** Ranked rows for each adjust of a reimbursement (DESIGN §8), computed from the tab's last 200 rows. */
  async candidates(id: string): Promise<AdjustCandidates[]> {
    const s = await this.getSuggestion(id);
    const event = s.parsedEvent;
    const out: AdjustCandidates[] = [];
    for (const [opIndex, op] of s.operations.entries()) {
      if (op.type !== 'adjust') continue;
      if (event?.type !== 'venmo_payment') {
        out.push({ opIndex, tabKey: op.tabKey, candidates: [] });
        continue;
      }
      const rows = await this.lastRows(op.tabKey);
      const candidates = rankCandidates(rows, {
        amountCents: Math.abs(op.deltaCents),
        paymentDate: event.date,
        note: event.note,
        partnerNames: this.settings.partnerNames,
      });
      out.push({ opIndex, tabKey: op.tabKey, candidates });
    }
    return out;
  }

  private async lastRows(tab: SpendingTabKey) {
    const { sheets } = this.deps;
    const last = (await sheets.findNextEmptyRow(tab)) - 1;
    if (last < 2) return [];
    const rows = await sheets.readRows(tab, { fromRow: Math.max(2, last - CANDIDATE_SCAN_ROWS + 1), toRow: last });
    return rows.flatMap((r) => (r.result.ok ? [{ rowNumber: r.rowNumber, row: r.result.row }] : []));
  }

  // ---------- emails ----------

  listEmails(
    disposition: EmailDisposition,
    page: PageRequest,
    filter: EmailListFilter = {},
  ): Promise<Page<SourceEmail>> {
    return this.deps.emails.listByDisposition(disposition, page, filter);
  }

  async viewEmail(messageId: string): Promise<{ email: SourceEmail; suggestions: Suggestion[] }> {
    const email = await this.getEmail(messageId);
    const suggestions: Suggestion[] = [];
    for (const id of email.suggestionIds) {
      const s = await this.deps.suggestions.get(id);
      if (s) suggestions.push(s);
    }
    return { email, suggestions };
  }

  /** The stored raw part, or `not_found` if the email or that part isn't stored (e.g. a text-only email's HTML). */
  async rawEmail(messageId: string, format: RawFormat): Promise<Uint8Array> {
    const email = await this.getEmail(messageId);
    const key = { html: email.blobKeyHtml, text: email.blobKeyText, headers: email.blobKeyHeaders }[format];
    // Stored keys are the ones sync wrote (`emailBlobKeys`); anything else is refused rather than read.
    if (key === undefined || key !== emailBlobKeys(messageId)[format]) throw notFound(`${format} part`);
    const body = await this.deps.blobs.get(key);
    if (body === undefined) throw notFound(`${format} part`);
    return body;
  }

  /**
   * Resolve an `unparsed`, `ignored` or `unreadable` email (a placeholder for a message sync gave up on) by hand
   * ("Dismiss", DESIGN §11): it is resolved in Gmail (labeled or trashed per `GMAIL_RESOLVE_ACTION`; under `none`
   * logged as "would resolve"; best effort, the message may be gone) and marked dismissed, which takes it out of the
   * waiting list (the repo's derived `waiting`, ADR-0024). A `suggested` email is resolved through its suggestions.
   */
  async dismiss(messageId: string, version: number, user: User): Promise<SourceEmail> {
    const email = await this.getEmail(messageId);
    if (email.version !== version) throw versionConflict();
    if (email.disposition === 'suggested') {
      throw new ServiceError('invalid_state', 'This email has suggestions: approve or reject them instead.', {
        disposition: email.disposition,
      });
    }
    if (email.dismissedAt !== undefined) throw new ServiceError('invalid_state', 'This email is already dismissed.');
    const now = this.now();
    // Resolve first, then the versioned update: if sync changed the email meanwhile (version_conflict), it is resolved
    // in Gmail but not yet marked dismissed; dismissing again with the fresh version finishes it (labeling and
    // trashing are both idempotent). An email already resolved (`resolved` set, by any action) isn't acted on again.
    const resolved =
      email.resolved ?? logResolveResult(this.deps.logger, messageId, await this.deps.mail.resolve(messageId), now);
    const next: SourceEmail = {
      ...email,
      dismissedAt: now,
      dismissedBy: user.email,
      ...(resolved === undefined ? {} : { resolved }),
    };
    try {
      const stored = await this.deps.emails.update(next, email.version);
      this.deps.logger.info('email.dismissed', { messageId, resolved: resolved?.action ?? 'none' });
      return stored;
    } catch (e) {
      if (e instanceof VersionConflictError) throw versionConflict();
      throw e;
    }
  }

  /**
   * "Add to budget" (item 5 before Stage 8, ADR-0025): turn an `unparsed` or `ignored` email into a pending `manual`
   * suggestion with no operations (its `draft` holds the email's New York date and, if the email shows exactly one
   * money amount, that amount: code only, never the AI), and move the email to `suggested`, which takes it out of
   * Needs attention. From then on it is an ordinary suggestion: approve publishes it, and the email is resolved by the
   * usual rule (DESIGN §11).
   *
   * Two writes, no transaction, so the order and the ID make every interleaving safe:
   * - the suggestion's ID is fixed per email (`manualSuggestionIdFor`), so a double click or a retry finds what an
   *   earlier attempt created instead of making a second one;
   * - the suggestion is written first, then the email (versioned). A crash in between leaves a visible pending
   *   suggestion and the email still in Needs attention; adding again links them. If Dismiss wins the email
   *   meanwhile, the new suggestion is rejected, so nothing stays pending for an email that was dismissed.
   * - An email already linked to its manual suggestion answers with that suggestion (the second of a double click).
   */
  async addFromEmail(messageId: string, version: number, user: User): Promise<Suggestion> {
    const email = await this.getEmail(messageId);
    const id = manualSuggestionIdFor(messageId, email.internalDate);
    if (email.disposition === 'suggested' && email.suggestionIds.includes(id)) {
      return (await this.deps.suggestions.get(id)) ?? (await this.createManual(id, email, user));
    }
    if (email.version !== version) throw versionConflict();
    if (email.dismissedAt !== undefined) throw new ServiceError('invalid_state', 'This email is already dismissed.');
    if (email.disposition !== 'unparsed' && email.disposition !== 'ignored') {
      throw new ServiceError('invalid_state', 'Only an unrecognized or ignored email can be added to the budget.', {
        disposition: email.disposition,
      });
    }
    const suggestion = await this.createManual(id, email, user);
    return this.linkManual(email, suggestion, user);
  }

  /** The stored manual suggestion for this email, or a new one (with its `create` Interaction). */
  private async createManual(id: string, email: SourceEmail, user: User): Promise<Suggestion> {
    const { suggestions, interactions, logger } = this.deps;
    const existing = await suggestions.get(id);
    if (existing) return checkManual(existing, email.messageId);
    const now = this.now();
    const rules = await this.deps.rules.getActive();
    const s: Suggestion = {
      id,
      kind: 'manual',
      status: 'pending',
      version: 0,
      sourceMessageIds: [email.messageId],
      aiOperations: [],
      operations: [],
      draft: manualDraft({ internalDate: email.internalDate, subject: email.subject, text: await this.textOf(email) }),
      opStatus: [],
      warnings: [],
      confidence: 1,
      rulesVersion: rules?.version ?? 0,
      modelId: 'manual',
      createdAt: now,
      updatedAt: now,
    };
    try {
      await suggestions.create(s);
    } catch (e) {
      if (!(e instanceof AlreadyExistsError)) throw e;
      // The other click of a double click created it a moment ago.
      const raced = await suggestions.get(id);
      if (raced === undefined) throw e;
      return checkManual(raced, email.messageId);
    }
    await interactions.append({
      suggestionId: id,
      id: this.deps.newId(),
      at: now,
      action: 'create',
      userEmail: user.email,
      after: s,
    });
    logger.info('suggestion.added_from_email', { messageId: email.messageId, suggestionId: id });
    return s;
  }

  /**
   * Link the email to its manual suggestion (`suggested`, versioned). On a conflict: already linked by the other
   * click → done; dismissed meanwhile → reject the suggestion and refuse; anything else → `version_conflict` (the
   * suggestion stays pending and adding again links it). Answers with the suggestion as stored after the link.
   */
  private async linkManual(email: SourceEmail, suggestion: Suggestion, user: User): Promise<Suggestion> {
    const next: SourceEmail = {
      ...email,
      disposition: 'suggested',
      suggestionIds: [...email.suggestionIds, suggestion.id],
    };
    try {
      await this.deps.emails.update(next, email.version);
    } catch (e) {
      if (!(e instanceof VersionConflictError)) throw e;
      const fresh = await this.getEmail(email.messageId);
      const linked = fresh.disposition === 'suggested' && fresh.suggestionIds.includes(suggestion.id);
      if (!linked && fresh.dismissedAt !== undefined) {
        await this.rejectUnlinked(suggestion, user);
        throw new ServiceError('invalid_state', 'This email was dismissed meanwhile.');
      }
      if (!linked) throw versionConflict();
    }
    // Re-read after the link, not before: a leftover suggestion approved or rejected from the inbox while this ran
    // (its publish skipped the email, which wasn't `suggested` yet) must still get its email resolved now (from
    // review). `resolveSourceEmails` is idempotent (`resolved`), so a double call is harmless.
    const current = (await this.deps.suggestions.get(suggestion.id)) ?? suggestion;
    if (current.status === 'published' || current.status === 'rejected') {
      await resolveSourceEmails(this.deps, current);
    }
    return current;
  }

  /** Reject a manual suggestion whose email was dismissed before it could be linked (best effort, logged). */
  private async rejectUnlinked(s: Suggestion, user: User): Promise<void> {
    if (s.status !== 'pending') return;
    let stored: Suggestion;
    try {
      stored = await this.deps.suggestions.update({ ...s, status: 'rejected', updatedAt: this.now() }, s.version);
    } catch (e) {
      // Changed meanwhile (someone opened it from the inbox): it stays visible there to approve or reject.
      this.deps.logger.warn('suggestion.unlinked_reject_failed', { suggestionId: s.id, error: describeError(e) });
      return;
    }
    try {
      await this.audit('reject', s, stored, user, 'The email was dismissed before it was added to the budget.');
    } catch (e) {
      // Rejected all the same; only History loses the line.
      this.deps.logger.warn('suggestion.unlinked_reject_audit_failed', {
        suggestionId: s.id,
        error: describeError(e),
      });
    }
  }

  /** The email's stored text part, for the prefill; '' when there is none or it can't be read (the prefill is optional). */
  private async textOf(email: SourceEmail): Promise<string> {
    const key = email.blobKeyText;
    if (key === undefined || key !== emailBlobKeys(email.messageId).text) return '';
    try {
      const body = await this.deps.blobs.get(key);
      return body === undefined ? '' : new TextDecoder().decode(body);
    } catch (e) {
      this.deps.logger.warn('email.prefill_unavailable', { messageId: email.messageId, error: describeError(e) });
      return '';
    }
  }

  // ---------- meta, rules, sync ----------

  /** Tab schemas plus category and method vocabularies, for building the edit form. */
  async tabs(): Promise<TabMeta[]> {
    const out: TabMeta[] = [];
    const groceryStores = [
      ...((await loadGroceryStores(this.deps, { logPrefix: 'meta', describe: describeError })) ?? []),
    ];
    for (const tabKey of Object.keys(TABS) as TabKey[]) {
      const def = TABS[tabKey];
      const none = { categories: [], methods: [], locations: [], groceryStores: [] };
      out.push({
        tabKey,
        // `mfa_money`'s owes headers name people (config, ADR-0032); this answer goes to signed-in users only.
        headers: [...(tabHeaders(tabKey, this.deps.sheets.mfaOwesHeaders) ?? [])],
        dateFormat: def.dateFormat,
        ...(isSpendingTab(tabKey)
          ? { ...(await this.lists(tabKey)), locations: [], groceryStores }
          : tabKey === 'calcio'
            ? { ...none, locations: await this.locations() }
            : none),
      });
    }
    return out;
  }

  /** The calcio Location list (`calcio-locations.ts`: the past year's venues, 6 h cache, never fails). */
  private async locations(): Promise<string[]> {
    return [...(await loadCalcioLocations(this.deps, { logPrefix: 'meta', describe: describeError }))];
  }

  /** The tab's Category and Method lists (`tab-lists.ts`: the sheet's dropdowns, 6 h cache, never fails). */
  private async lists(tab: SpendingTabKey): Promise<{ categories: string[]; methods: string[] }> {
    const lists = await loadTabLists(this.deps, tab, {
      cardRoutes: this.settings.cardRoutes,
      logPrefix: 'meta',
      describe: describeError,
    });
    return { categories: [...(lists.categories ?? [])], methods: [...lists.methods] };
  }

  async activeRules(): Promise<ParsingRules | undefined> {
    return this.deps.rules.getActive();
  }

  /** Stored versions, newest first, at most `RULES_VERSIONS_LIMIT` (the Rules screen's history). */
  async rulesVersions(): Promise<ParsingRules[]> {
    return (await this.deps.rules.list()).slice(0, RULES_VERSIONS_LIMIT);
  }

  async putRules(text: string, user: User): Promise<ParsingRules> {
    try {
      const created = await this.deps.rules.createVersion({ text, createdBy: user.email, createdAt: this.now() });
      this.deps.logger.info('rules.updated', { version: created.version });
      return created;
    } catch (e) {
      if (e instanceof VersionConflictError) throw versionConflict();
      throw e;
    }
  }

  /**
   * "Sync now": refused (`rate_limited`, with the seconds to wait) if the last run or request started less than
   * 5 minutes ago, so clicks can't stack runs or burn Gmail/Sheets quota (AI is already capped per day). The request
   * is recorded atomically before the run is started. A run still in progress isn't visible here (`lastRunAt` is
   * written when a run ends): the triggered run then finds `lock#sync` held and does nothing, which is harmless since
   * the running one does the work, but the click still starts the cooldown.
   */
  async requestSync(): Promise<string> {
    const { meta, clock, syncTrigger, logger } = this.deps;
    const cursor = await meta.getSyncCursor();
    if (!cursor || (cursor.historyId === undefined && cursor.startFrom === undefined)) {
      throw new ServiceError('invalid_state', 'Sync has no starting point yet: run `pnpm sync:init`.');
    }
    const now = clock.now().getTime();
    const lastRequest = await meta.getSyncRequest();
    // `lastRunAt` is when the last finished run started (sync writes it at the end of the run).
    const last = Math.max(
      cursor.lastRunAt === undefined ? 0 : Date.parse(cursor.lastRunAt),
      lastRequest === undefined ? 0 : Date.parse(lastRequest.requestedAt),
    );
    const wait = last + SYNC_COOLDOWN_MS - now;
    if (wait > 0) throw rateLimited(wait);
    const runId = this.deps.newId();
    const taken = await meta.takeSyncRequest(
      { requestedAt: new Date(now).toISOString(), runId },
      new Date(now - SYNC_COOLDOWN_MS).toISOString(),
    );
    if (!taken) throw rateLimited(SYNC_COOLDOWN_MS);
    try {
      await syncTrigger.start(runId);
    } catch (e) {
      // The cooldown is used up with nothing running; the next scheduled run still happens.
      logger.error('sync.trigger_failed', { runId, error: describeError(e) });
      throw e;
    }
    logger.info('sync.requested', { runId });
    return runId;
  }

  async syncStatus(): Promise<SyncStatus> {
    const { meta, suggestions } = this.deps;
    const cursor = await meta.getSyncCursor();
    const request = await meta.getSyncRequest();
    let pendingCount = 0;
    let cursorPage: string | undefined;
    do {
      const page = await suggestions.listByStatus('pending', { cursor: cursorPage, limit: 100 });
      pendingCount += page.items.length;
      cursorPage = page.cursor;
    } while (cursorPage !== undefined && pendingCount < MAX_PENDING_COUNT);
    return {
      initialized: cursor !== undefined && (cursor.historyId !== undefined || cursor.startFrom !== undefined),
      ...(cursor?.lastRunAt === undefined ? {} : { lastRunAt: cursor.lastRunAt }),
      ...(cursor?.lastSuccessAt === undefined ? {} : { lastSuccessAt: cursor.lastSuccessAt }),
      ...(cursor?.lastError === undefined ? {} : { lastError: cursor.lastError }),
      ...(cursor?.lastAiIssue === undefined ? {} : { lastAiIssue: cursor.lastAiIssue }),
      ...(request === undefined ? {} : { lastRequestedAt: request.requestedAt }),
      pendingCount: Math.min(pendingCount, MAX_PENDING_COUNT),
      resolveAction: this.deps.mail.resolveAction,
      gmailAccount: this.settings.gmailAccount,
      partnerReviewLabel: this.settings.partnerReviewLabel,
      partnerTabLabel: this.settings.partnerTabLabel,
      mfaOwesHeaders: [...this.deps.sheets.mfaOwesHeaders],
    };
  }

  // ---------- helpers ----------

  private now(): string {
    return this.deps.clock.now().toISOString();
  }

  private async getSuggestion(id: string): Promise<Suggestion> {
    const s = await this.deps.suggestions.get(id);
    if (s === undefined) throw notFound('suggestion');
    return s;
  }

  private async getEmail(messageId: string): Promise<SourceEmail> {
    const e = await this.deps.emails.get(messageId);
    if (e === undefined) throw notFound('email');
    return e;
  }

  private async load(id: string, version: number): Promise<Suggestion> {
    const s = await this.getSuggestion(id);
    if (s.version !== version) throw versionConflict();
    return s;
  }

  private async update(next: Suggestion, expectedVersion: number): Promise<Suggestion> {
    try {
      return await this.deps.suggestions.update(next, expectedVersion);
    } catch (e) {
      if (e instanceof VersionConflictError) throw versionConflict();
      if (e instanceof NotFoundError) throw notFound('suggestion');
      throw e;
    }
  }

  private async audit(
    action: Interaction['action'],
    before: Suggestion,
    after: Suggestion,
    user: User,
    note?: string,
  ): Promise<void> {
    await this.deps.interactions.append({
      suggestionId: before.id,
      id: this.deps.newId(),
      at: this.now(),
      action,
      userEmail: user.email,
      before,
      after,
      ...(note === undefined ? {} : { note }),
    });
  }
}

/** A stored suggestion found under an email's manual ID must be that email's manual suggestion (else a hash collision). */
function checkManual(s: Suggestion, messageId: string): Suggestion {
  if (s.kind !== 'manual' || !s.sourceMessageIds.includes(messageId)) {
    throw new Error('manual suggestion ID collision');
  }
  return s;
}

function invalidState(status: string, verb: string): ServiceError {
  return new ServiceError('invalid_state', `A ${status} suggestion can’t be ${verb}.`, { status });
}

function validation(code: string): ServiceError {
  return new ServiceError('validation_failed', 'That row can’t be used for this operation.', { code });
}

function rateLimited(waitMs: number): ServiceError {
  const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return new ServiceError('rate_limited', 'A sync ran or was requested less than 5 minutes ago.', {
    retryAfterSeconds,
  });
}
