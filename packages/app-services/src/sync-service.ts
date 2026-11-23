/**
 * SyncService (ARCHITECTURE §6.2): new budget-inbox mail → stored SourceEmails + pending Suggestions.
 *
 * One run: take `lock#sync`; list message IDs since the cursor (history, or the ingest query since `startFrom` /
 * after an expired history); for each new message: fetch → ingest filter → parse → Venmo dedupe/link → suggester →
 * draft → duplicate check → store (blobs, suggestions, then the email last) → trash if due; then advance the cursor.
 *
 * Failure policy:
 * - A message that can't be fetched, read against storage (dedupe/pending/rules lookups) or stored (Gmail/DynamoDB/
 *   blob error) is retried by the next run: the cursor is NOT advanced while any message of the run failed that way.
 *   Already-stored messages are skipped next time.
 * - Any other failure after the fetch (parser, suggester, builder, validation) stores the email as `unparsed` with no
 *   suggestion, so one bad message can't block the inbox.
 * - A wrong mailbox, a revoked token (`invalid_grant`) or a lost lock stops the run without advancing the cursor.
 * - A crash between creating a suggestion and storing its email reprocesses the message next run. Suggestion IDs are
 *   derived from (message, event) (`suggestionIdFor`), so the run finds the stored suggestion and reuses it: no
 *   second suggestion, no second AI call.
 *
 * Logs carry IDs, counts and codes only (CLAUDE.md rule 8).
 */
import { Suggestion, type ParsedEvent, type SourceEmail, type SyncCursor, type TabKey } from '@budget-helper/contracts';
import {
  allSuggestionsResolved,
  buildDraft,
  buildParserRegistry,
  duplicateWarnings,
  enrichmentRequest,
  parseMailbox,
  parseView,
  pendingEntries,
  planVenmo,
  shouldIngest,
  unwrapForwarded,
  venmoDedupeLookupKeys,
  venmoLinkDecision,
  type BuildContext,
  type EmailParser,
  type Enrichment,
  type ExistingEntry,
  type IngestConfig,
  type MessageView,
  type ParserContext,
  type Party,
} from '@budget-helper/domain';
import { emailBlobKeys } from './blob-keys.js';
import {
  GoogleApiError,
  WrongMailboxError,
  type FetchedMessage,
  type MailPort,
  type SheetPort,
} from './ports/google.js';
import type { Logger } from './ports/logger.js';
import {
  AlreadyExistsError,
  VersionConflictError,
  type BlobPort,
  type Clock,
  type EmailsRepo,
  type Lease,
  type LockPort,
  type MetaRepo,
  type RulesRepo,
  type SuggestionsRepo,
} from './ports/persistence.js';
import type { SuggesterPort } from './ports/suggester.js';
import { suggestionIdFor } from './suggestion-id.js';

export const SYNC_LOCK = 'sync';
export const SYNC_LOCK_TTL_MS = 5 * 60_000;
/** The expired-history fallback lists mail since the last success minus this margin (ARCHITECTURE §6.2). */
export const FALLBACK_MARGIN_MS = 24 * 60 * 60_000;
/** Runs a message may fail to be fetched/stored before sync gives up on it and lets the cursor move on. */
export const MAX_MESSAGE_RUNS = 3;
/** …and only once its first failure is at least this old, so an outage doesn't make sync give up on good mail. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** Cap on remembered failing messages (the cursor is one DynamoDB item). */
const MAX_FAILING = 500;
/** How many of a tab's last rows the duplicate check reads. */
export const SHEET_LOOKBACK_ROWS = 200;
/** Gmail labels of messages that are never ingested (matches the adapter's history filter). */
const SKIPPED_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

export interface SyncDeps {
  mail: MailPort;
  /** Read-only here: the duplicate check reads the last rows of the tabs a run appends to. */
  sheets: Pick<SheetPort, 'findNextEmptyRow' | 'readRows'>;
  emails: EmailsRepo;
  suggestions: SuggestionsRepo;
  meta: MetaRepo;
  rules: Pick<RulesRepo, 'getActive'>;
  lock: LockPort;
  blobs: BlobPort;
  suggester: SuggesterPort;
  clock: Clock;
  logger: Logger;
}

export interface SyncSettings {
  ingest: IngestConfig;
  parser: ParserContext;
  build: BuildContext;
  /** AUTO_TRASH_IGNORED: trash `ignored` emails (Venmo requests, statements) right away (DESIGN §11). */
  autoTrashIgnored: boolean;
}

export interface SyncSummary {
  outcome: 'completed' | 'locked' | 'not_initialized';
  usedFallback: boolean;
  /** Message IDs returned by Gmail for this run. */
  listed: number;
  alreadyStored: number;
  /** Not from an allowlisted sender (never stored). */
  notIngested: number;
  /** Deleted since listing, or labelled Draft/Spam/Trash. */
  skipped: number;
  stored: number;
  suggested: number;
  ignored: number;
  unparsed: number;
  suggestionsCreated: number;
  /** Venmo copies linked to an existing suggestion. */
  linked: number;
  trashed: number;
  /** Trash was due but `GMAIL_TRASH_ENABLED=false`. */
  wouldTrash: number;
  /** Stored as `unparsed` because processing failed after the fetch. */
  processingErrors: number;
  /** Couldn't be fetched or stored; retried next run (the cursor didn't advance) unless given up on. */
  notStored: number;
  /** Message IDs given up on in this run (MAX_MESSAGE_RUNS failed runs over GIVE_UP_AFTER_MS): no longer retried. */
  gaveUp: string[];
  cursorAdvanced: boolean;
  /** Tabs whose sheet rows couldn't be read, so the duplicate check only used pending suggestions. */
  duplicateCheckSkipped: TabKey[];
}

/** Another holder took `lock#sync` (this run's lease expired). The run stops; the cursor isn't advanced. */
export class SyncLockLostError extends Error {
  override readonly name = 'SyncLockLostError';
  constructor() {
    super('lost lock#sync during the run (lease expired)');
  }
}

/** Errors that stop the whole run instead of failing one message. */
function isFatal(e: unknown): boolean {
  return (
    e instanceof WrongMailboxError ||
    e instanceof SyncLockLostError ||
    (e instanceof GoogleApiError && e.reason === 'invalid_grant')
  );
}

/**
 * A storage read during processing failed (DynamoDB throttling, a network error…). The message is retried next run
 * like a fetch/store failure, instead of being stored as `unparsed` for good.
 */
class RetryableError extends Error {
  override readonly name = 'RetryableError';
  constructor(override readonly cause: unknown) {
    super('a storage read failed during processing');
  }
}

/** Run a port call made during processing; its failure is retryable (fatal errors still stop the run). */
async function retryable<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw isFatal(e) ? e : new RetryableError(e);
  }
}

/**
 * A value-free description of an error for logs and `lastError`. Only our own error classes carry a message (built
 * from codes, never content); anything else is reduced to its name.
 */
export function describeError(e: unknown): string {
  const ours =
    e instanceof GoogleApiError ||
    e instanceof WrongMailboxError ||
    e instanceof SyncLockLostError ||
    e instanceof VersionConflictError ||
    e instanceof AlreadyExistsError;
  if (ours) return `${e.name}: ${e.message}`.slice(0, 500);
  return e instanceof Error ? e.name : 'unknown error';
}

interface Processed {
  disposition: SourceEmail['disposition'];
  parserId?: string;
  created: Suggestion[];
  /** Existing suggestions this message is linked to (before persist: as found; after: as stored). */
  linkTo: Suggestion[];
  /** Whose Venmo account each `linkTo` copy came from, by suggestion id (re-checked on a write conflict). */
  linkOwners: Map<string, Party>;
  /** Ids in `created` that an earlier, interrupted run already stored (not created again). */
  resumed: Set<string>;
  /** Links actually added by this run (a re-run of an already-linked copy adds none). Set by `persist`. */
  newLinks: number;
}

/** Per-run state: what this run created (the dedupe index lags writes) and cached lookups. */
class RunState {
  readonly summary: SyncSummary;
  /** Suggestions created or linked this run, by id, at their latest stored version. */
  readonly touched = new Map<string, Suggestion>();
  pending: ExistingEntry[] | undefined;
  readonly sheetEntries = new Map<TabKey, ExistingEntry[]>();
  rulesVersion: number | undefined;
  /** Messages that couldn't be fetched or stored this run. */
  readonly failed = new Set<string>();

  constructor(usedFallback: boolean, listed: number) {
    this.summary = {
      outcome: 'completed',
      usedFallback,
      listed,
      alreadyStored: 0,
      notIngested: 0,
      skipped: 0,
      stored: 0,
      suggested: 0,
      ignored: 0,
      unparsed: 0,
      suggestionsCreated: 0,
      linked: 0,
      trashed: 0,
      wouldTrash: 0,
      processingErrors: 0,
      notStored: 0,
      gaveUp: [],
      cursorAdvanced: false,
      duplicateCheckSkipped: [],
    };
  }
}

const emptySummary = (outcome: SyncSummary['outcome']): SyncSummary => ({ ...new RunState(false, 0).summary, outcome });

export class SyncService {
  private readonly registry: readonly EmailParser[];
  /** `lock#sync` while `run` holds it. */
  private lease: Lease | undefined;

  constructor(
    private readonly deps: SyncDeps,
    private readonly settings: SyncSettings,
  ) {
    this.registry = buildParserRegistry(settings.parser);
  }

  /**
   * One sync run. Returns `locked` if another run holds the lock and `not_initialized` if there is no cursor yet
   * (run `pnpm sync:init`). Throws on a run-stopping error (wrong mailbox, revoked token, lost lock, listing failed),
   * after recording it as the cursor's `lastError`.
   */
  async run(): Promise<SyncSummary> {
    const { lock, meta, logger } = this.deps;
    const acquired = await lock.acquire(SYNC_LOCK, SYNC_LOCK_TTL_MS);
    if (!acquired) return emptySummary('locked');
    this.lease = acquired;
    try {
      const cursor = await meta.getSyncCursor();
      if (!cursor || (cursor.historyId === undefined && cursor.startFrom === undefined)) {
        return emptySummary('not_initialized');
      }
      const runAt = this.deps.clock.now().toISOString();
      try {
        const listing = await this.list(cursor);
        if (listing.usedFallback) logger.warn('sync.history_expired', { fallback: 'messages.list' });
        const run = new RunState(listing.usedFallback, listing.ids.length);
        for (const id of listing.ids) {
          await this.keepLease();
          await this.processMessage(id, run);
        }
        // Prove the lease is still ours right before the cursor write: another run may have taken an expired one.
        await this.keepLease({ force: true });
        await meta.putSyncCursor(this.nextCursor(cursor, listing.nextHistoryId, runAt, run));
        logger.info('sync.run', {
          ...run.summary,
          duplicateCheckSkipped: run.summary.duplicateCheckSkipped.join(','),
          gaveUp: run.summary.gaveUp.join(','),
        });
        return run.summary;
      } catch (e) {
        // After losing the lock another run owns the cursor: don't overwrite it with this run's stale copy.
        if (!(e instanceof SyncLockLostError)) {
          await meta.putSyncCursor({ ...cursor, lastRunAt: runAt, lastError: describeError(e) }).catch(() => undefined);
        }
        throw e;
      }
    } finally {
      const held = this.takeLease();
      if (held) await lock.release(held).catch(() => false);
    }
  }

  /**
   * Advance to `nextHistoryId` unless a message failed this run and sync hasn't given up on it; then keep the old
   * cursor and remember the failures. Sync gives up on a message only after it failed MAX_MESSAGE_RUNS runs AND its
   * first failure is GIVE_UP_AFTER_MS old: a poison message stops blocking after about a day, while an outage
   * (Gmail 5xx, S3 down) only delays mail. A message is logged and named in `lastError` once, when given up on.
   */
  private nextCursor(cursor: SyncCursor, nextHistoryId: string, runAt: string, run: RunState): SyncCursor {
    const now = new Date(runAt).getTime();
    const prior = new Map((cursor.failing ?? []).map((f) => [f.messageId, f]));
    const failing = [...run.failed].map((messageId) => {
      const before = prior.get(messageId);
      const entry = { messageId, runs: (before?.runs ?? 0) + 1, firstFailedAt: before?.firstFailedAt ?? runAt };
      const due = entry.runs >= MAX_MESSAGE_RUNS && now - new Date(entry.firstFailedAt).getTime() >= GIVE_UP_AFTER_MS;
      return before?.gaveUp || due ? { ...entry, gaveUp: true as const } : entry;
    });
    const holding = failing.filter((f) => !('gaveUp' in f));
    // Newly given up only (a given-up message that keeps failing is logged once).
    run.summary.gaveUp = failing
      .filter((f) => 'gaveUp' in f && !prior.get(f.messageId)?.gaveUp)
      .map((f) => f.messageId);
    for (const messageId of run.summary.gaveUp) {
      this.deps.logger.warn('sync.message.gave_up', { messageId });
    }
    run.summary.cursorAdvanced = holding.length === 0;
    if (!run.summary.cursorAdvanced) {
      return {
        ...cursor,
        lastRunAt: runAt,
        lastError: `${holding.length} message(s) could not be stored; the cursor was not advanced`,
        // Given-up ones are kept too (so they don't count from 1 again); oldest failures first if over the cap.
        failing: failing.sort((a, b) => a.firstFailedAt.localeCompare(b.firstFailedAt)).slice(0, MAX_FAILING),
      };
    }
    const gaveUp = run.summary.gaveUp;
    return {
      historyId: nextHistoryId,
      lastRunAt: runAt,
      lastSuccessAt: runAt,
      ...(gaveUp.length === 0
        ? {}
        : { lastError: `gave up on ${gaveUp.length} message(s): ${gaveUp.join(',')}`.slice(0, 500) }),
    };
  }

  private async list(cursor: SyncCursor): Promise<{ ids: string[]; nextHistoryId: string; usedFallback: boolean }> {
    const { mail, clock } = this.deps;
    if (cursor.historyId === undefined) {
      // First run from a date (`sync:init --since`): no history yet, list by query.
      const since = new Date(cursor.startFrom ?? clock.now().toISOString());
      return { ...(await mail.listMessageIdsSince(since)), usedFallback: false };
    }
    const base = cursor.lastSuccessAt ?? cursor.startFrom ?? cursor.lastRunAt ?? clock.now().toISOString();
    const fallbackSince = new Date(new Date(base).getTime() - FALLBACK_MARGIN_MS);
    return mail.listNewMessageIds({ historyId: cursor.historyId, fallbackSince });
  }

  /** The current lease (renewals replace it), cleared for the next run. */
  private takeLease(): Lease | undefined {
    const held = this.lease;
    this.lease = undefined;
    return held;
  }

  /**
   * Renew the lease once less than half of it is left (or always, with `force`); a lost lease stops the run. Called
   * before each message, before a message's writes (a slow fetch or AI call may have eaten the lease), and, forced,
   * before the cursor write.
   */
  private async keepLease(opts: { force?: boolean } = {}): Promise<void> {
    const lease = this.lease;
    if (!lease) throw new SyncLockLostError();
    if (opts.force !== true && lease.expiresAt - this.deps.clock.now().getTime() > SYNC_LOCK_TTL_MS / 2) return;
    const renewed = await this.deps.lock.renew(lease, SYNC_LOCK_TTL_MS);
    if (!renewed) throw new SyncLockLostError();
    this.lease = renewed;
  }

  // ---------- One message ----------

  private async processMessage(id: string, run: RunState): Promise<void> {
    const { emails, mail, logger } = this.deps;
    const s = run.summary;
    let fetched: FetchedMessage | undefined;
    try {
      if (await emails.exists(id)) {
        s.alreadyStored++;
        return;
      }
      fetched = await mail.getMessage(id);
    } catch (e) {
      if (isFatal(e)) throw e;
      s.notStored++;
      run.failed.add(id);
      logger.warn('sync.message.not_stored', { messageId: id, step: 'fetch', error: describeError(e) });
      return;
    }
    if (!fetched || fetched.labelIds.some((l) => SKIPPED_LABELS.has(l))) {
      s.skipped++;
      return;
    }

    let view: MessageView | undefined;
    try {
      view = unwrapForwarded(fetched.message);
    } catch (e) {
      logger.warn('sync.message.unreadable', { messageId: id, error: describeError(e) });
    }
    // Unreadable (a bug, not data): fall back to the envelope sender, so a bank or Venmo email is stored as
    // `unparsed` for review instead of being dropped, while other mail is still never stored.
    const ingest = view ? shouldIngest(view, this.settings.ingest) : this.envelopeIngested(fetched.message);
    if (!ingest) {
      s.notIngested++;
      return;
    }

    let processed: Processed;
    try {
      if (!view) throw new Error('unreadable message');
      processed = await this.process(view, run);
    } catch (e) {
      if (isFatal(e)) throw e;
      if (e instanceof RetryableError) {
        s.notStored++;
        run.failed.add(id);
        logger.warn('sync.message.not_stored', { messageId: id, step: 'process', error: describeError(e.cause) });
        return;
      }
      s.processingErrors++;
      logger.warn('sync.message.processing_error', { messageId: id, error: describeError(e) });
      processed = {
        disposition: 'unparsed',
        created: [],
        linkTo: [],
        linkOwners: new Map(),
        resumed: new Set(),
        newLinks: 0,
      };
    }

    // A slow fetch or AI call may have outlasted the lease: never write without holding it (lost → run stops).
    await this.keepLease();
    let email: SourceEmail;
    try {
      email = await this.persist(fetched, processed, run);
    } catch (e) {
      if (isFatal(e)) throw e;
      s.notStored++;
      run.failed.add(id);
      logger.warn('sync.message.not_stored', { messageId: id, step: 'store', error: describeError(e) });
      return;
    }
    s.stored++;
    s[processed.disposition]++;
    s.suggestionsCreated += processed.created.length - processed.resumed.size;
    s.linked += processed.newLinks;
    logger.info('sync.message.stored', {
      messageId: id,
      disposition: processed.disposition,
      parserId: processed.parserId,
      suggestions: processed.created.length,
      linked: processed.newLinks,
    });
    await this.trashIfDue(email, processed, run);
  }

  /**
   * The ingest check for a message that can't be unwrapped, from its raw headers only: an ingest sender, or the owner
   * with a calcio subject. (The owner's forwards can't be recognized without unwrapping, so they aren't stored.)
   */
  private envelopeIngested(msg: FetchedMessage['message']): boolean {
    const address = parseMailbox(msg.from)?.address;
    if (address === undefined) return false;
    const { ingestSenders, selfEmails, calcioSubject } = this.settings.ingest;
    const has = (list: readonly string[]) => list.some((a) => a.trim().toLowerCase() === address);
    if (has(ingestSenders)) return true;
    const subject = new RegExp(calcioSubject.source, calcioSubject.flags.replace(/[gy]/g, ''));
    return has(selfEmails) && subject.test(msg.subject.trim());
  }

  /** Parse and turn the events into new suggestions or links. Nothing is written here. */
  private async process(view: MessageView, run: RunState): Promise<Processed> {
    const result = parseView(view, this.registry);
    const none = {
      created: [],
      linkTo: [],
      linkOwners: new Map<string, Party>(),
      resumed: new Set<string>(),
      newLinks: 0,
    };
    if (result.kind === 'ignored') return { disposition: 'ignored', parserId: result.parserId, ...none };
    if (result.kind === 'unparsed') {
      // Stage 5b adds the AI fallback for these; until then they wait in "Needs attention".
      return {
        disposition: 'unparsed',
        ...(result.parserId === undefined ? {} : { parserId: result.parserId }),
        ...none,
      };
    }
    const created: Suggestion[] = [];
    const linkTo: Suggestion[] = [];
    const linkOwners = new Map<string, Party>();
    const resumed = new Set<string>();
    for (const [index, event] of result.events.entries()) {
      // A previous run may have created this suggestion and then failed before storing the email: reuse it.
      const id = suggestionIdFor(view.id, index, view.internalDate);
      const earlier = await retryable(() => this.deps.suggestions.get(id));
      if (earlier?.sourceMessageIds.includes(view.id)) {
        created.push(earlier);
        resumed.add(id);
        continue;
      }
      const dedupe = await this.findLinkTarget(event, view.id, run);
      if (dedupe.target) {
        linkTo.push(dedupe.target.suggestion);
        linkOwners.set(dedupe.target.suggestion.id, dedupe.target.owner);
        continue;
      }
      created.push(await this.newSuggestion(event, id, view.id, run, dedupe.nearMiss));
    }
    return { disposition: 'suggested', parserId: result.parserId, created, linkTo, linkOwners, resumed, newLinks: 0 };
  }

  /**
   * For a self↔partner Venmo copy: the existing suggestion for the same transfer (its other copy), looked up by
   * dedupe key with the date ±1 day, among stored suggestions and those touched this run (the index lags). Runs
   * before the suggester, so a linked copy costs no AI call. `nearMiss`: same key but not linkable (a separate
   * transfer of the same amount).
   */
  private async findLinkTarget(
    event: ParsedEvent,
    messageId: string,
    run: RunState,
  ): Promise<{ target?: { suggestion: Suggestion; owner: Party }; nearMiss: boolean }> {
    if (event.type !== 'venmo_payment') return { nearMiss: false };
    const identity = this.settings.build.identity;
    const plan = planVenmo(event, identity);
    if (!plan.ok || plan.dedupeKey === undefined) return { nearMiss: false };
    const keys = venmoDedupeLookupKeys(event, plan.owner, plan.counterparty);
    const byId = new Map<string, Suggestion>();
    for (const s of run.touched.values())
      if (s.dedupeKey !== undefined && keys.includes(s.dedupeKey)) byId.set(s.id, s);
    for (const key of keys) {
      const found = await retryable(() => this.deps.suggestions.findByDedupeKey(key));
      for (const s of found) if (!byId.has(s.id)) byId.set(s.id, s);
    }
    // Preference: a suggestion this copy is already on (a re-run), then the exact date, then ±1 day, oldest first.
    const decided = [...byId.values()].map((s) => ({
      s,
      decision: venmoLinkDecision(s, messageId, plan.owner, identity),
    }));
    // keys = [exact, −1, +1], so the index ranks the date; `already_linked` outranks any date.
    const rank = (d: (typeof decided)[number]) =>
      (d.decision === 'already_linked' ? 0 : keys.length) + keys.indexOf(d.s.dedupeKey ?? '');
    decided.sort(
      (a, b) => rank(a) - rank(b) || a.s.createdAt.localeCompare(b.s.createdAt) || a.s.id.localeCompare(b.s.id),
    );
    const best = decided.find((d) => d.decision !== 'separate');
    if (best) return { target: { suggestion: best.s, owner: plan.owner }, nearMiss: false };
    return { nearMiss: decided.length > 0 };
  }

  private async newSuggestion(
    event: ParsedEvent,
    id: string,
    messageId: string,
    run: RunState,
    nearMiss: boolean,
  ): Promise<Suggestion> {
    const { suggester } = this.deps;
    // Storage reads first (both cached per run): if one fails, the message is retried without having paid for an
    // AI call that would then be made again.
    const rulesVersion = await this.rulesVersion(run);
    await this.loadPending(run);
    const req = enrichmentRequest(event, this.settings.build);
    let enrichment: Enrichment | undefined;
    if (req?.kind === 'purchase') enrichment = { kind: 'purchase', value: await suggester.enrichPurchase(req.request) };
    if (req?.kind === 'calcio') enrichment = { kind: 'calcio', value: await suggester.extractCalcio(req.request) };
    const draft = buildDraft(event, this.settings.build, enrichment);

    const tabs = new Set(draft.operations.filter((op) => op.type === 'append').map((op) => op.tabKey));
    const existing = await this.existingEntries([...tabs], run);
    const warnings = [...draft.warnings, ...duplicateWarnings(draft.operations, existing)];
    if (nearMiss) {
      warnings.push({
        code: 'possible_duplicate',
        message: 'another Venmo transfer of this amount within a day already has its suggestion',
      });
    }
    const now = this.deps.clock.now().toISOString();
    return Suggestion.parse({
      id,
      kind: draft.kind,
      status: 'pending',
      version: 0,
      sourceMessageIds: [messageId],
      ...(draft.dedupeKey === undefined ? {} : { dedupeKey: draft.dedupeKey }),
      aiOperations: draft.operations,
      operations: draft.operations,
      opStatus: draft.operations.map((_, index) => ({ index, state: 'todo' })),
      warnings,
      confidence: draft.confidence,
      rulesVersion,
      modelId: suggester.modelId,
      parsedEvent: event,
      createdAt: now,
      updatedAt: now,
    });
  }

  private async rulesVersion(run: RunState): Promise<number> {
    run.rulesVersion ??= (await retryable(() => this.deps.rules.getActive()))?.version ?? 0;
    return run.rulesVersion;
  }

  /** Pending suggestions' appends as they were when the run started (listed once per run). */
  private async loadPending(run: RunState): Promise<ExistingEntry[]> {
    if (run.pending === undefined) {
      const entries: ExistingEntry[] = [];
      let cursor: string | undefined;
      do {
        const page = await retryable(() => this.deps.suggestions.listByStatus('pending', { cursor }));
        for (const s of page.items) entries.push(...pendingEntries(s.operations));
        cursor = page.cursor;
      } while (cursor !== undefined);
      run.pending = entries;
    }
    return run.pending;
  }

  /** Pending suggestions' appends (listed once per run, plus this run's) and the last rows of each tab in `tabs`. */
  private async existingEntries(tabs: TabKey[], run: RunState): Promise<ExistingEntry[]> {
    if (tabs.length === 0) return [];
    const pending = await this.loadPending(run);
    const fromRun = [...run.touched.values()]
      .filter((s) => s.status === 'pending')
      .flatMap((s) => pendingEntries(s.operations));
    const sheet = await Promise.all(tabs.map((t) => this.sheetEntries(t, run)));
    return [...pending, ...fromRun, ...sheet.flat()];
  }

  /** The tab's last rows (dates and amounts only). A read failure skips the sheet check for that tab this run. */
  private async sheetEntries(tabKey: TabKey, run: RunState): Promise<ExistingEntry[]> {
    const cached = run.sheetEntries.get(tabKey);
    if (cached) return cached;
    let entries: ExistingEntry[] = [];
    try {
      const next = await this.deps.sheets.findNextEmptyRow(tabKey);
      const toRow = next - 1;
      const fromRow = Math.max(2, next - SHEET_LOOKBACK_ROWS);
      if (toRow >= fromRow) {
        const rows = await this.deps.sheets.readRows(tabKey, { fromRow, toRow });
        entries = rows.flatMap((r) =>
          r.result.ok
            ? [{ tabKey, date: r.result.row.date, priceCents: r.result.row.priceCents, source: 'sheet' as const }]
            : [],
        );
      }
    } catch (e) {
      if (isFatal(e)) throw e;
      run.summary.duplicateCheckSkipped.push(tabKey);
      this.deps.logger.warn('sync.duplicate_check.sheet_unavailable', { tabKey, error: describeError(e) });
    }
    run.sheetEntries.set(tabKey, entries);
    return entries;
  }

  // ---------- Writes ----------

  /** Blobs, then new suggestions, then links, then the email (last: its existence marks the message as done). */
  private async persist(fetched: FetchedMessage, processed: Processed, run: RunState): Promise<SourceEmail> {
    const { blobs, suggestions, emails, clock } = this.deps;
    const msg = fetched.message;
    const keys = emailBlobKeys(msg.id);
    if (msg.html !== undefined) await blobs.put(keys.html, msg.html);
    if (msg.text !== undefined) await blobs.put(keys.text, msg.text);
    const headers = {
      id: msg.id,
      threadId: fetched.threadId,
      internalDate: msg.internalDate,
      from: msg.from,
      ...(msg.to === undefined ? {} : { to: msg.to }),
      subject: msg.subject,
      ...(msg.date === undefined ? {} : { date: msg.date }),
      labelIds: fetched.labelIds,
    };
    await blobs.put(keys.headers, JSON.stringify(headers, null, 2));

    for (const s of processed.created) {
      if (!processed.resumed.has(s.id)) await suggestions.create(s);
      run.touched.set(s.id, s);
    }
    const linked: Suggestion[] = [];
    for (const target of processed.linkTo) {
      const owner = processed.linkOwners.get(target.id);
      if (owner === undefined) throw new Error('link without its owner');
      if (!target.sourceMessageIds.includes(msg.id)) processed.newLinks++;
      const stored = await this.link(target, msg.id, owner);
      run.touched.set(stored.id, stored);
      linked.push(stored);
    }
    processed.linkTo = linked;

    const email: SourceEmail = {
      messageId: msg.id,
      threadId: fetched.threadId,
      from: msg.from,
      ...(msg.to === undefined ? {} : { to: msg.to }),
      subject: msg.subject,
      internalDate: msg.internalDate,
      ...(fetched.historyId === undefined ? {} : { historyId: fetched.historyId }),
      ...(msg.html === undefined ? {} : { blobKeyHtml: keys.html }),
      ...(msg.text === undefined ? {} : { blobKeyText: keys.text }),
      blobKeyHeaders: keys.headers,
      ...(processed.parserId === undefined ? {} : { parserId: processed.parserId }),
      disposition: processed.disposition,
      suggestionIds: [...processed.created, ...linked].map((s) => s.id),
      version: 0,
      ingestedAt: clock.now().toISOString(),
    };
    await emails.create(email);
    return email;
  }

  /**
   * Add `messageId` (a copy from `owner`'s account) to `target.sourceMessageIds`. Optimistic; on a conflict, re-read
   * once and re-check that the copy is still the other side of the transfer.
   */
  private async link(target: Suggestion, messageId: string, owner: Party): Promise<Suggestion> {
    const { suggestions, clock } = this.deps;
    const identity = this.settings.build.identity;
    let current = target;
    for (let attempt = 0; ; attempt++) {
      if (current.sourceMessageIds.includes(messageId)) return current;
      const next = {
        ...current,
        sourceMessageIds: [...current.sourceMessageIds, messageId],
        updatedAt: clock.now().toISOString(),
      };
      try {
        return await suggestions.update(next, current.version);
      } catch (e) {
        if (!(e instanceof VersionConflictError) || attempt > 0) throw e;
        const fresh = await suggestions.get(current.id);
        // If another message was linked first, this one is no longer the other side of the transfer.
        if (!fresh || venmoLinkDecision(fresh, messageId, owner, identity) === 'separate') throw e;
        current = fresh;
      }
    }
  }

  /** `ignored` with AUTO_TRASH_IGNORED, or linked only to suggestions already published/rejected (DESIGN §11). */
  private async trashIfDue(email: SourceEmail, processed: Processed, run: RunState): Promise<void> {
    const due =
      (processed.disposition === 'ignored' && this.settings.autoTrashIgnored) ||
      (processed.disposition === 'suggested' &&
        processed.created.length === 0 &&
        allSuggestionsResolved(processed.linkTo.map((s) => s.status)));
    if (!due) return;
    const { mail, emails, logger, clock } = this.deps;
    try {
      const result = await mail.trash(email.messageId);
      if (result === 'disabled') {
        run.summary.wouldTrash++;
        logger.info('sync.would_trash', { messageId: email.messageId });
      } else if (result === 'trashed') {
        run.summary.trashed++;
        await emails.update({ ...email, trashedAt: clock.now().toISOString() }, email.version);
      }
    } catch (e) {
      if (isFatal(e)) throw e;
      logger.warn('sync.trash_failed', { messageId: email.messageId, error: describeError(e) });
    }
  }
}
