/**
 * SyncService (ARCHITECTURE §6.2): new budget-inbox mail → stored SourceEmails + pending Suggestions.
 *
 * One run: take `lock#sync`; list message IDs since the cursor (history, or every message since `startFrom` / after an
 * expired history); for each new message: fetch → skip Spam/Trash/drafts and mail the inbox sent → parse → Venmo
 * dedupe/link → suggester → draft → duplicate check → store (blobs, suggestions, then the email last) → resolve if due;
 * then advance the cursor.
 *
 * Every other message is stored (ADR-0018): one no parser handles becomes `unparsed`, shown under "Needs attention"
 * for the owner to act on or dismiss, so nothing that reaches the budget inbox is silently dropped.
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
import {
  AiErrorCode,
  isSpendingAppend,
  Suggestion,
  aiUnavailableCalcioWarningMessage,
  aiUnavailableWarningMessage,
  moreSeriousAiCode,
  type AiIssue,
  type NoSuggestion,
  type MemoryEntry,
  type Operation,
  type ParsedEvent,
  type SheetCalcioRow,
  type SheetSpendingRow,
  type GaveUpStep,
  type SourceEmail,
  type SpendingTabKey,
  type SyncCursor,
  type TabKey,
  type Warning,
} from '@budget-helper/contracts';
import {
  allSuggestionsResolved,
  appReimbursements,
  buildDraft,
  calcioVenue,
  buildParserRegistry,
  duplicateWarnings,
  enrichmentRequest,
  fallbackDraft,
  fallbackRequest,
  groceryStoreWarnings,
  hasGroceriesRow,
  isAccountSecurityMail,
  localDateOf,
  newCategoryWarnings,
  normalizeMerchant,
  normalizeTeam,
  parseView,
  pendingEntries,
  placeholderCalcio,
  placeholderEnrichment,
  planVenmo,
  recentLocations,
  reimbursedDuplicateWarnings,
  reimbursementEvidenceTab,
  sheetReimbursements,
  snapToOptions,
  untrustedForwardWarning,
  unwrapForwarded,
  venmoDedupeLookupKeys,
  venmoLinkDecision,
  type BuildContext,
  type CalcioEnrichment,
  type CalcioExtractionRequest,
  type Draft,
  type EmailParser,
  type Enrichment,
  type ExistingEntry,
  type KnownReimbursement,
  type MessageView,
  type ParserContext,
  type Party,
  type PurchaseEnrichmentRequest,
  type TabOptions,
} from '@budget-helper/domain';
import { emailBlobKeys } from './blob-keys.js';
import { loadGroceryStores } from './grocery-stores.js';
import { loadTabLists, type TabLists } from './tab-lists.js';
import {
  GoogleApiError,
  WrongMailboxError,
  type FetchedMessage,
  type MailPort,
  type SheetPort,
  type SheetRowRead,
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
  type MemoryRepo,
  type MetaRepo,
  type RulesRepo,
  type SuggestionsRepo,
} from './ports/persistence.js';
import { SuggesterError, type CalcioContext, type SuggesterPort, type SuggestionContext } from './ports/suggester.js';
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
/** How many of those rows the AI gets as style examples (DESIGN §12: ~50). */
export const AI_EXAMPLE_ROWS = 50;
/** How many earlier approvals for the same merchant the AI gets. */
export const AI_MEMORY_HITS = 3;
/** How many of the calcio tab's past-year venues the AI gets for its guess. */
export const AI_CALCIO_VENUES = 20;
/**
 * The reimbursed-row duplicate check reads published suggestions created within this many days (newest first, at
 * most `REIMBURSEMENT_SCAN_LIMIT`): a reimbursement comes at most 21 days after its purchase, plus a margin for late
 * card alerts.
 */
export const REIMBURSEMENT_LOOKBACK_DAYS = 60;
export const REIMBURSEMENT_SCAN_LIMIT = 1000;
const SPENDING_TABS: readonly SpendingTabKey[] = ['spending', 'partner_spending'];
/** Shown when the AI couldn't answer and placeholders were used, naming why (DESIGN §12; item 7 before Stage 8). */
export function aiUnavailableWarning(code: string): Warning {
  return { code: 'needs_review', message: aiUnavailableWarningMessage(code) };
}

/**
 * The value-free code of a suggester failure, for the summary, the cursor and the email. Anything that isn't a
 * `SuggesterError` (a bug) or carries a code outside the stored pattern is `unexpected`, so a write never fails on it.
 */
export function suggesterErrorCode(e: unknown): string {
  if (e instanceof SuggesterError && AiErrorCode.safeParse(e.code).success) return e.code;
  return 'unexpected';
}

/**
 * The cursor's `lastAiIssue` after a run (owner decision D1): set by a run with AI failures (`failed`, the most serious
 * code) or a limit reached (`limit`); cleared by a run that made AI calls with neither; kept by a run with no AI calls,
 * so a key problem isn't forgotten just because no mail came in.
 */
export function nextAiIssue(previous: AiIssue | undefined, s: SyncSummary, at: string): AiIssue | undefined {
  const limit = s.aiLimit === undefined ? {} : { limit: s.aiLimit };
  if (s.aiFailures > 0) {
    const code = s.aiFailureCode === undefined ? {} : { code: s.aiFailureCode };
    return { at, kind: 'failed', ...code, failures: s.aiFailures, skipped: s.aiCallsSkipped, ...limit };
  }
  if (s.aiLimit !== undefined) return { at, kind: 'limit', failures: 0, skipped: s.aiCallsSkipped, ...limit };
  if (s.aiCalls > 0) return undefined;
  return previous;
}

/** `cursor` with `lastAiIssue` set to `issue`, or without it. */
function withAiIssue(cursor: SyncCursor, issue: AiIssue | undefined): SyncCursor {
  const rest = { ...cursor };
  delete rest.lastAiIssue;
  return issue === undefined ? rest : { ...rest, lastAiIssue: issue };
}
/**
 * Most suggester calls (enrichment or fallback; each at most 2 requests) one run makes. A spending guard: a flood of
 * mail or a bug that keeps re-processing messages can't run up an AI bill. Past it, card/Venmo suggestions get
 * placeholders and unparsed emails wait in "Needs attention" (DESIGN §12).
 */
export const MAX_AI_CALLS_PER_RUN = 100;
/**
 * Most suggester calls per New York day, across all runs (counted atomically in Meta `ai-usage#<date>`). Bounds AI
 * spending however often sync runs (a schedule, "Sync now", retries): about 200 requests a day at most.
 */
export const MAX_AI_CALLS_PER_DAY = 100;
/**
 * Flood breaker: a run whose listing has more not-yet-stored messages than this processes none of them and stops
 * with SyncFloodError (cursor kept), so a flooded inbox costs almost nothing until someone looks (DESIGN §12). A normal run lists
 * a handful; a first `sync:init --since` over months may need `allowFlood`.
 */
export const MAX_NEW_MESSAGES_PER_RUN = 500;
/** Shown on suggestions made after a run or the day reached its AI call limit. */
export const AI_CAP_WARNING: Warning = {
  code: 'needs_review',
  message: 'the AI call limit was reached: description and category are placeholders',
};
/** The same for a calcio log (Stage 5c). */
export const AI_CAP_CALCIO_WARNING: Warning = {
  code: 'needs_review',
  message: 'the AI call limit was reached: the date, duration and notes are placeholders',
};
/** Gmail labels of messages that are never ingested (matches the adapter's history filter). */
const SKIPPED_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

/**
 * Never stored: Spam, Trash and drafts, and mail the budget inbox itself sent (labelled Sent but not Inbox; a message
 * to itself has both and is kept). Edge: a message to itself that is archived before sync sees it has lost Inbox and
 * is skipped too; accepted, since the budget inbox doesn't normally write to itself.
 */
function isSkipped(labelIds: readonly string[]): boolean {
  if (labelIds.some((l) => SKIPPED_LABELS.has(l))) return true;
  return labelIds.includes('SENT') && !labelIds.includes('INBOX');
}

export interface SyncDeps {
  mail: MailPort;
  /**
   * Read-only here: the duplicate check and the AI's examples read the last rows of the tabs involved; the Category
   * and Method lists (the dropdowns, else recent rows) and the grocery store list refresh the Meta cache.
   */
  sheets: Pick<
    SheetPort,
    'findNextEmptyRow' | 'readRows' | 'readCategoryVocab' | 'readDropdownLists' | 'readGroceryStores'
  >;
  emails: EmailsRepo;
  suggestions: SuggestionsRepo;
  meta: MetaRepo;
  rules: Pick<RulesRepo, 'getActive'>;
  /** Earlier approvals for the same merchant, given to the AI (empty until publishing records them, Stage 6b). */
  memory: Pick<MemoryRepo, 'latest'>;
  lock: LockPort;
  blobs: BlobPort;
  suggester: SuggesterPort;
  clock: Clock;
  logger: Logger;
}

export interface SyncSettings {
  parser: ParserContext;
  build: BuildContext;
  /** Override MAX_AI_CALLS_PER_RUN / MAX_AI_CALLS_PER_DAY / MAX_NEW_MESSAGES_PER_RUN (tests). */
  maxAiCallsPerRun?: number;
  maxAiCallsPerDay?: number;
  maxNewMessagesPerRun?: number;
  /**
   * Process a listing above the flood limit (`pnpm sync --allow-flood`, after checking the inbox). If that run can't
   * advance the cursor, the cursor is marked `floodAllowed` and later runs keep going until it advances.
   */
  allowFlood?: boolean;
}

export interface SyncSummary {
  outcome: 'completed' | 'locked' | 'not_initialized';
  usedFallback: boolean;
  /** Message IDs returned by Gmail for this run. */
  listed: number;
  alreadyStored: number;
  /** Deleted since listing, labelled Draft/Spam/Trash, or sent by the budget inbox. */
  skipped: number;
  stored: number;
  suggested: number;
  ignored: number;
  unparsed: number;
  /** `unreadable` placeholders stored this run for messages given up on (listed under Needs attention). */
  unreadable: number;
  suggestionsCreated: number;
  /** Venmo copies linked to an existing suggestion. */
  linked: number;
  /** Linked copies labeled or trashed in Gmail (per `GMAIL_RESOLVE_ACTION`). */
  resolved: number;
  /** Resolving was due but `GMAIL_RESOLVE_ACTION=none`. */
  wouldResolve: number;
  /** Stored as `unparsed` because processing failed after the fetch. */
  processingErrors: number;
  /** Couldn't be fetched or stored; retried next run (the cursor didn't advance) unless given up on. */
  notStored: number;
  /** Message IDs given up on in this run (MAX_MESSAGE_RUNS failed runs over GIVE_UP_AFTER_MS): no longer retried. */
  gaveUp: string[];
  cursorAdvanced: boolean;
  /** Tabs whose sheet rows couldn't be read, so the duplicate check only used pending suggestions. */
  duplicateCheckSkipped: TabKey[];
  /** Suggester calls that failed after their retry (placeholders used, or the fallback skipped). */
  aiFailures: number;
  /** The most serious failure code of those (`moreSeriousAiCode`: a key, credit or model problem wins). */
  aiFailureCode?: string;
  /** Suggester calls made this run (each at most 2 requests). */
  aiCalls: number;
  /** Suggester calls skipped because the run or the day reached its AI call limit. */
  aiCallsSkipped: number;
  /** Which limit stopped AI calls this run, if any (the first one reached). */
  aiLimit?: 'run' | 'day';
  /** Suggestions created by the AI fallback for unparsed emails. */
  fallbackSuggestions: number;
  /** Unparsed account-security emails kept away from the AI (ADR-0018). */
  securitySkipped: number;
}

/** Another holder took `lock#sync` (this run's lease expired). The run stops; the cursor isn't advanced. */
export class SyncLockLostError extends Error {
  override readonly name = 'SyncLockLostError';
  constructor() {
    super('lost lock#sync during the run (lease expired)');
  }
}

/**
 * The flood breaker tripped: the listing had more than MAX_NEW_MESSAGES_PER_RUN messages not yet stored, so nothing
 * was processed and the cursor wasn't advanced (DESIGN §12). Fix the cause, then run once with `allowFlood`.
 */
export class SyncFloodError extends Error {
  override readonly name = 'SyncFloodError';
  constructor(
    readonly listed: number,
    readonly max: number,
  ) {
    super(`${listed} messages listed, more than ${max} of them new (the flood limit); nothing was processed`);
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
    e instanceof SyncFloodError ||
    e instanceof SuggesterError ||
    e instanceof VersionConflictError ||
    e instanceof AlreadyExistsError;
  if (ours) return `${e.name}: ${e.message}`.slice(0, 500);
  return e instanceof Error ? e.name : 'unknown error';
}

interface Processed {
  /** Never `unreadable`: that is only the placeholder for a message sync gave up on (`recordGaveUp`). */
  disposition: Exclude<SourceEmail['disposition'], 'unreadable'>;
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
  /** `unparsed` only: why there is no suggestion (stored on the email for Needs attention). */
  noSuggestion?: NoSuggestion;
}

/** Per-run state: what this run created (the dedupe index lags writes) and cached lookups. */
class RunState {
  readonly summary: SyncSummary;
  /** Suggestions created or linked this run, by id, at their latest stored version. */
  readonly touched = new Map<string, Suggestion>();
  pending: ExistingEntry[] | undefined;
  /** Reimbursements the app published recently (the reimbursed-row duplicate check), listed once per run. */
  reimbursements: KnownReimbursement[] | undefined;
  /** Each tab's last SHEET_LOOKBACK_ROWS rows, read once; `undefined` when the read failed. */
  readonly sheetRows = new Map<TabKey, SheetRowRead<TabKey>[] | undefined>();
  /** Each spending tab's Category and Method lists, read once. */
  readonly lists = new Map<SpendingTabKey, TabLists>();
  /** The "Grocery stores tracked" list, read once when a draft first has a `groceries` row (`list` may be unknown). */
  groceryStores: { list: readonly string[] | undefined } | undefined;
  rules: { version: number; text?: string } | undefined;
  /** Messages that couldn't be fetched or stored this run, with the step and a value-free code (`describeError`). */
  readonly failed = new Map<string, { step: GaveUpStep; code: string }>();
  /** Keep `floodAllowed` on the cursor if this run can't advance it (an allowed flood's backlog isn't through). */
  floodAllowed = false;

  constructor(usedFallback: boolean, listed: number) {
    this.summary = {
      outcome: 'completed',
      usedFallback,
      listed,
      alreadyStored: 0,
      skipped: 0,
      stored: 0,
      suggested: 0,
      ignored: 0,
      unparsed: 0,
      unreadable: 0,
      suggestionsCreated: 0,
      linked: 0,
      resolved: 0,
      wouldResolve: 0,
      processingErrors: 0,
      notStored: 0,
      gaveUp: [],
      cursorAdvanced: false,
      duplicateCheckSkipped: [],
      aiFailures: 0,
      aiCalls: 0,
      aiCallsSkipped: 0,
      fallbackSuggestions: 0,
      securitySkipped: 0,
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
   * (run `pnpm sync:init`). Throws on a run-stopping error (wrong mailbox, revoked token, lost lock, listing failed, flood),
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
      // Hoisted so a run-stopping error still records the AI failures seen before it.
      let run: RunState | undefined;
      try {
        const listing = await this.list(cursor);
        if (listing.usedFallback) logger.warn('sync.history_expired', { fallback: 'messages.list' });
        // Skipped while an earlier --allow-flood run's backlog is still being worked through (cursor.floodAllowed).
        if (this.settings.allowFlood !== true && cursor.floodAllowed !== true) await this.checkFlood(listing.ids);
        run = new RunState(listing.usedFallback, listing.ids.length);
        // Only an allowed run that was actually over the limit marks the cursor (a small --allow-flood run doesn't).
        run.floodAllowed =
          cursor.floodAllowed === true ||
          (this.settings.allowFlood === true &&
            listing.ids.length > (this.settings.maxNewMessagesPerRun ?? MAX_NEW_MESSAGES_PER_RUN));
        for (const id of listing.ids) {
          await this.keepLease();
          await this.processMessage(id, run);
        }
        // Writes placeholders for messages given up on (each checks the lease first), then the next cursor.
        const next = await this.nextCursor(cursor, listing.nextHistoryId, runAt, run);
        // Prove the lease is still ours right before the cursor write: another run may have taken an expired one.
        await this.keepLease({ force: true });
        await meta.putSyncCursor(next);
        logger.info('sync.run', {
          ...run.summary,
          duplicateCheckSkipped: run.summary.duplicateCheckSkipped.join(','),
          gaveUp: run.summary.gaveUp.join(','),
        });
        return run.summary;
      } catch (e) {
        // After losing the lock another run owns the cursor: don't overwrite it with this run's stale copy.
        if (!(e instanceof SyncLockLostError)) {
          const issue = run === undefined ? cursor.lastAiIssue : nextAiIssue(cursor.lastAiIssue, run.summary, runAt);
          await meta
            .putSyncCursor(withAiIssue({ ...cursor, lastRunAt: runAt, lastError: describeError(e) }, issue))
            .catch(() => undefined);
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
   *
   * Giving up first stores an `unreadable` placeholder (`recordGaveUp`) so the message is listed under Needs attention
   * (owner rule: every email is seen; item 3 before Stage 8). If that write fails, the message isn't given up on in
   * this run: it keeps holding the cursor and the next run tries again (owner decision Q2, ADR-0024).
   */
  private async nextCursor(
    cursor: SyncCursor,
    nextHistoryId: string,
    runAt: string,
    run: RunState,
  ): Promise<SyncCursor> {
    const aiIssue = nextAiIssue(cursor.lastAiIssue, run.summary, runAt);
    const now = new Date(runAt).getTime();
    const prior = new Map((cursor.failing ?? []).map((f) => [f.messageId, f]));
    type Entry = NonNullable<SyncCursor['failing']>[number];
    const failing: Entry[] = [];
    const newlyGivenUp: string[] = [];
    for (const [messageId, failure] of run.failed) {
      const before = prior.get(messageId);
      const entry = { messageId, runs: (before?.runs ?? 0) + 1, firstFailedAt: before?.firstFailedAt ?? runAt };
      const due = entry.runs >= MAX_MESSAGE_RUNS && now - new Date(entry.firstFailedAt).getTime() >= GIVE_UP_AFTER_MS;
      if (before?.gaveUp) {
        // Given up in an earlier run but still listed and failing: normally that's code from before the placeholders
        // (a recorded message is skipped as stored). Record it now, best effort (a no-op if a record exists); it was
        // logged when given up and no longer holds the cursor either way.
        await this.recordGaveUp(messageId, entry, failure, runAt, run);
        failing.push({ ...entry, gaveUp: true });
      } else if (due && (await this.recordGaveUp(messageId, entry, failure, runAt, run))) {
        failing.push({ ...entry, gaveUp: true });
        newlyGivenUp.push(messageId);
      } else {
        failing.push(entry);
      }
    }
    const holding = failing.filter((f) => f.gaveUp === undefined);
    run.summary.gaveUp = newlyGivenUp;
    for (const messageId of newlyGivenUp) {
      this.deps.logger.warn('sync.message.gave_up', { messageId });
    }
    run.summary.cursorAdvanced = holding.length === 0;
    if (!run.summary.cursorAdvanced) {
      return withAiIssue(
        {
          ...cursor,
          lastRunAt: runAt,
          lastError: `${holding.length} message(s) could not be stored; the cursor was not advanced`,
          // Given-up ones are kept too (so they don't count from 1 again); oldest failures first if over the cap.
          failing: failing.sort((a, b) => a.firstFailedAt.localeCompare(b.firstFailedAt)).slice(0, MAX_FAILING),
          // An allowed flood stays allowed until its backlog is through (the advanced cursor below drops the flag).
          ...(run.floodAllowed ? { floodAllowed: true as const } : {}),
        },
        aiIssue,
      );
    }
    const gaveUp = run.summary.gaveUp;
    return withAiIssue(
      {
        historyId: nextHistoryId,
        lastRunAt: runAt,
        lastSuccessAt: runAt,
        ...(gaveUp.length === 0
          ? {}
          : { lastError: `gave up on ${gaveUp.length} message(s): ${gaveUp.join(',')}`.slice(0, 500) }),
      },
      aiIssue,
    );
  }

  /**
   * Store the `unreadable` placeholder for a message sync gives up on: the message ID and `gaveUp` only, no content and
   * no address (CLAUDE.md rules 1 and 8). Its `internalDate` is the first failure's time, since the receive time isn't
   * known. True when it is stored, or a record of the message already exists (e.g. an earlier run stored it after all;
   * never overwritten). False when the write failed: the caller then keeps the message holding the cursor.
   */
  private async recordGaveUp(
    messageId: string,
    entry: { runs: number; firstFailedAt: string },
    failure: { step: GaveUpStep; code: string },
    runAt: string,
    run: RunState,
  ): Promise<boolean> {
    const placeholder: SourceEmail = {
      messageId,
      from: '',
      subject: '',
      internalDate: new Date(entry.firstFailedAt).getTime(),
      disposition: 'unreadable',
      suggestionIds: [],
      version: 0,
      gaveUp: { at: runAt, firstFailedAt: entry.firstFailedAt, runs: entry.runs, ...failure },
      ingestedAt: runAt,
    };
    try {
      await this.keepLease();
      await this.deps.emails.create(placeholder);
      run.summary.unreadable++;
      return true;
    } catch (e) {
      if (e instanceof AlreadyExistsError) return true;
      if (isFatal(e)) throw e;
      this.deps.logger.warn('sync.message.gave_up_not_recorded', { messageId, error: describeError(e) });
      return false;
    }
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

  /**
   * Flood breaker (DESIGN §12): throws SyncFloodError, before any fetch, storage or AI call, when the listing has
   * more than MAX_NEW_MESSAGES_PER_RUN messages that aren't stored yet. Only a listing over the limit is checked
   * against storage, and counting stops at limit + 1, so a flood costs at most that many reads per run. (After an
   * `--allow-flood` run that couldn't advance the cursor, `cursor.floodAllowed` skips this check entirely, so neither
   * stored nor skipped messages of that backlog trip it again.)
   */
  private async checkFlood(ids: readonly string[]): Promise<void> {
    const max = this.settings.maxNewMessagesPerRun ?? MAX_NEW_MESSAGES_PER_RUN;
    if (ids.length <= max) return;
    let unstored = 0;
    for (const id of ids) {
      if (!(await this.deps.emails.exists(id))) unstored++;
      if (unstored > max) {
        this.deps.logger.error('sync.flood', { listed: ids.length, max });
        throw new SyncFloodError(ids.length, max);
      }
    }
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

  /** A message that couldn't be fetched or stored: retried next run (the cursor holds) until sync gives up on it. */
  private notStored(run: RunState, messageId: string, step: GaveUpStep, error: unknown): void {
    const code = describeError(error);
    run.summary.notStored++;
    run.failed.set(messageId, { step, code: code.slice(0, 200) });
    this.deps.logger.warn('sync.message.not_stored', { messageId, step, error: code });
  }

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
      this.notStored(run, id, 'fetch', e);
      return;
    }
    if (!fetched || isSkipped(fetched.labelIds)) {
      s.skipped++;
      return;
    }

    let processed: Processed;
    try {
      // An unwrap that throws (a bug, not data) lands below as a processing error: stored as `unparsed`.
      processed = await this.process(unwrapForwarded(fetched.message), run);
    } catch (e) {
      if (isFatal(e)) throw e;
      if (e instanceof RetryableError) {
        this.notStored(run, id, 'process', e.cause);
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
        noSuggestion: { reason: 'processing_error' },
      };
    }

    // A slow fetch or AI call may have outlasted the lease: never write without holding it (lost → run stops).
    await this.keepLease();
    let email: SourceEmail;
    try {
      email = await this.persist(fetched, processed, run);
    } catch (e) {
      if (isFatal(e)) throw e;
      this.notStored(run, id, 'store', e);
      return;
    }
    s.stored++;
    s[processed.disposition]++;
    s.suggestionsCreated += processed.created.length - processed.resumed.size;
    s.fallbackSuggestions += processed.created.filter(
      (c) => c.kind === 'fallback' && !processed.resumed.has(c.id),
    ).length;
    s.linked += processed.newLinks;
    logger.info('sync.message.stored', {
      messageId: id,
      disposition: processed.disposition,
      parserId: processed.parserId,
      suggestions: processed.created.length,
      linked: processed.newLinks,
    });
    await this.resolveIfDue(email, processed, run);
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
    if (result.kind === 'unparsed') return this.fallback(view, result.parserId, run);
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
      const forward = untrustedForwardWarning(event, view, this.settings.build.identity.selfEmails);
      created.push(await this.newSuggestion(event, id, view.id, run, dedupe.nearMiss, forward));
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
    /** `needs_review` for a card alert forwarded by someone other than the owner. */
    forwardWarning: Warning | undefined,
  ): Promise<Suggestion> {
    // Storage reads first (all cached per run): if one fails, the message is retried without having paid for an
    // AI call that would then be made again.
    await this.loadRules(run);
    await this.loadPending(run);
    const req = enrichmentRequest(event, this.settings.build);
    let enrichment: Enrichment | undefined;
    let context: SuggestionContext | undefined;
    const pre: Warning[] = forwardWarning ? [forwardWarning] : [];
    if (req?.kind === 'purchase') {
      context = await this.context([req.request.tabKey], run, req.request);
      enrichment = { kind: 'purchase', value: await this.enrich(req.request, context, messageId, run, pre) };
    }
    if (req?.kind === 'calcio') enrichment = await this.calcio(req.request, messageId, run, pre);
    const draft = buildDraft(event, this.settings.build, enrichment);
    const post: Warning[] = nearMiss
      ? [
          {
            code: 'possible_duplicate',
            message: 'another Venmo transfer of this amount within a day already has its suggestion',
          },
        ]
      : [];
    return this.toSuggestion(draft, { id, messageId, event, pre, post, context }, run);
  }

  /**
   * The AI's judgment fields for a row. If the suggester fails (after its own retry), the deterministic placeholders
   * are used and the suggestion is flagged, so an AI outage or throttle never loses a known-sender email.
   */
  private async enrich(
    request: PurchaseEnrichmentRequest,
    context: SuggestionContext,
    messageId: string,
    run: RunState,
    warnings: Warning[],
  ) {
    if (!(await this.takeAiCall(run, messageId))) {
      warnings.push(AI_CAP_WARNING);
      return placeholderEnrichment(request);
    }
    try {
      return await this.deps.suggester.enrichPurchase(request, context);
    } catch (e) {
      if (isFatal(e)) throw e;
      const code = this.noteAiFailure(run, e);
      this.deps.logger.warn('sync.ai.enrich_failed', { messageId, error: describeError(e) });
      warnings.push(aiUnavailableWarning(code));
      return placeholderEnrichment(request);
    }
  }

  /**
   * A calcio log (DESIGN §9, Stage 5c): the AI reads it (counted against the AI limits like any call), then the team's
   * venue is looked up in memory and the tab's recent rows. If the AI is over a limit or fails, the log still gets a
   * suggestion with placeholders (send date, no duration, the whole text) and a warning naming why, as for card
   * emails. Without AI (`SUGGESTER=off`/`fake`) the suggester's answer is used as placeholders, unchecked.
   */
  private async calcio(
    request: CalcioExtractionRequest,
    messageId: string,
    run: RunState,
    warnings: Warning[],
  ): Promise<CalcioEnrichment> {
    const { suggester } = this.deps;
    const rows = await this.calcioRows(run);
    const placeholder = (): CalcioEnrichment => ({
      kind: 'calcio',
      value: placeholderCalcio(request),
      read: 'placeholder',
    });
    if (!suggester.usesAi) {
      return { kind: 'calcio', value: await suggester.extractCalcio(request, { venues: [] }), read: 'placeholder' };
    }
    if (!(await this.takeAiCall(run, messageId))) {
      warnings.push(AI_CAP_CALCIO_WARNING);
      return placeholder();
    }
    const context: CalcioContext = {
      ...(run.rules?.text === undefined ? {} : { rulesText: run.rules.text }),
      venues: rows === undefined ? [] : recentLocations(rows, request.sentDate).slice(0, AI_CALCIO_VENUES),
    };
    let value;
    try {
      value = await suggester.extractCalcio(request, context);
    } catch (e) {
      if (isFatal(e)) throw e;
      const code = this.noteAiFailure(run, e);
      this.deps.logger.warn('sync.ai.calcio_failed', { messageId, error: describeError(e) });
      warnings.push({ code: 'needs_review', message: aiUnavailableCalcioWarningMessage(code) });
      return placeholder();
    }
    const team = normalizeTeam(value.teamOrEvent);
    const memory = team === undefined ? [] : await this.memoryAt(`calcio-team#${team}`, 1);
    const venue = team === undefined ? undefined : calcioVenue(team, memory, rows ?? []);
    return { kind: 'calcio', value, read: 'ai', ...(venue === undefined ? {} : { venue }) };
  }

  /** The calcio tab's last rows (shared with the duplicate check); `undefined` when the tab couldn't be read. */
  private async calcioRows(run: RunState): Promise<SheetCalcioRow[] | undefined> {
    const rows = await this.sheetRows('calcio', run);
    return rows?.flatMap((r) => (r.result.ok ? [r.result.row as SheetCalcioRow] : []));
  }

  /** Count a failed suggester call and keep the run's most serious code (`SyncCursor.lastAiIssue`). Returns its code. */
  private noteAiFailure(run: RunState, e: unknown): string {
    const code = suggesterErrorCode(e);
    run.summary.aiFailures++;
    run.summary.aiFailureCode = moreSeriousAiCode(run.summary.aiFailureCode, code);
    return code;
  }

  /**
   * Count one suggester call against the run's limit, then the New York day's (an atomic counter in Meta, so it holds
   * across runs). `false` once either is reached; the first limit hit is logged once and named in the summary. A
   * failed counter write is retryable: the message is retried next run rather than calling the AI uncounted. Calcio
   * extraction is counted like any call (Stage 5c). A suggester that doesn't use AI
   * (`SUGGESTER=off`/`fake`) is never limited or counted: its placeholders cost nothing.
   */
  private async takeAiCall(run: RunState, messageId: string): Promise<boolean> {
    if (!this.deps.suggester.usesAi) return true;
    const s = run.summary;
    const perRun = this.settings.maxAiCallsPerRun ?? MAX_AI_CALLS_PER_RUN;
    const perDay = this.settings.maxAiCallsPerDay ?? MAX_AI_CALLS_PER_DAY;
    let limit: 'run' | 'day' | undefined = s.aiLimit;
    if (limit === undefined && s.aiCalls >= perRun) limit = 'run';
    if (limit === undefined) {
      const day = localDateOf(this.deps.clock.now());
      if (await retryable(() => this.deps.meta.takeAiCall(day, perDay))) {
        s.aiCalls++;
        return true;
      }
      limit = 'day';
    }
    if (s.aiLimit === undefined) {
      s.aiLimit = limit;
      this.deps.logger.warn('sync.ai.limit_reached', { limit, max: limit === 'run' ? perRun : perDay, messageId });
    }
    s.aiCallsSkipped++;
    return false;
  }

  /**
   * An unparsed email (ADR-0018): account-security mail never goes to the AI; anything else gets the AI fallback on
   * its redacted text. No suggestion when the AI finds nothing budget-related or fails: the email then waits in
   * "Needs attention" (stored as `unparsed`, never retried).
   */
  private async fallback(view: MessageView, parserId: string | undefined, run: RunState): Promise<Processed> {
    const unparsed: Processed = {
      disposition: 'unparsed',
      ...(parserId === undefined ? {} : { parserId }),
      created: [],
      linkTo: [],
      linkOwners: new Map(),
      resumed: new Set(),
      newLinks: 0,
    };
    const because = (noSuggestion: NoSuggestion): Processed => ({ ...unparsed, noSuggestion });
    if (isAccountSecurityMail(view)) {
      run.summary.securitySkipped++;
      return because({ reason: 'account_security' });
    }
    const suggested = (s: Suggestion, resumed: boolean): Processed => ({
      ...unparsed,
      disposition: 'suggested',
      created: [s],
      resumed: resumed ? new Set([s.id]) : new Set(),
    });
    const id = suggestionIdFor(view.id, 0, view.internalDate);
    const earlier = await retryable(() => this.deps.suggestions.get(id));
    if (earlier?.sourceMessageIds.includes(view.id)) return suggested(earlier, true);

    await this.loadRules(run);
    await this.loadPending(run);
    const identity = this.settings.build.identity;
    const request = fallbackRequest(view, parserId, {
      selfEmails: identity.selfEmails,
      names: { selfNames: identity.selfNames, partnerNames: identity.partnerNames },
    });
    // Past the run's or the day's AI limit the email waits in "Needs attention" (not retried, like a failed fallback).
    if (!(await this.takeAiCall(run, view.id))) return because({ reason: 'ai_limit' });
    const context = await this.context(SPENDING_TABS, run);
    let extraction;
    try {
      extraction = await this.deps.suggester.fallbackExtract(request, context);
    } catch (e) {
      if (isFatal(e)) throw e;
      const aiCode = this.noteAiFailure(run, e);
      this.deps.logger.warn('sync.ai.fallback_failed', { messageId: view.id, error: describeError(e) });
      return because({ reason: 'ai_failed', aiCode });
    }
    const draft = fallbackDraft(extraction, request);
    if (!draft) return because({ reason: this.deps.suggester.usesAi ? 'not_budget' : 'ai_off' });
    const s = await this.toSuggestion(draft, { id, messageId: view.id, pre: [], post: [], context }, run);
    return suggested(s, false);
  }

  /**
   * A pending suggestion from a draft, with the duplicate and new-category checks. A category (and a fallback's
   * method) that matches one of the tab's options except for case is first given the option's spelling.
   */
  private async toSuggestion(
    unsnapped: Draft,
    o: {
      id: string;
      messageId: string;
      event?: ParsedEvent;
      /** Warnings shown before / after the draft's own. */
      pre: Warning[];
      post: Warning[];
      /** The AI context the draft was made with, if any: its Category and Method lists. */
      context: SuggestionContext | undefined;
    },
    run: RunState,
  ): Promise<Suggestion> {
    const vocab = o.context?.vocab ?? {};
    const options: TabOptions = {};
    for (const tab of SPENDING_TABS) options[tab] = { categories: vocab[tab], methods: o.context?.methods[tab] };
    const snapped = snapToOptions(unsnapped.operations, unsnapped.draftRow, options, {
      methods: unsnapped.kind === 'fallback',
    });
    const draft: Draft = {
      ...unsnapped,
      operations: snapped.operations,
      ...(snapped.draftRow === undefined ? {} : { draftRow: snapped.draftRow }),
    };
    const tabs = new Set(draft.operations.filter((op) => op.type === 'append').map((op) => op.tabKey));
    const existing = await this.existingEntries([...tabs], run);
    const duplicates = duplicateWarnings(draft.operations, existing);
    const reimbursed =
      o.event?.type === 'card_purchase'
        ? (await this.reimbursedWarnings(draft.operations, run)).filter(
            (w) => !duplicates.some((d) => d.opIndex === w.opIndex),
          )
        : [];
    const warnings = [
      ...o.pre,
      ...draft.warnings,
      ...duplicates,
      ...reimbursed,
      ...newCategoryWarnings(draft.operations, draft.draftRow, vocab),
      ...(hasGroceriesRow(draft.operations, draft.draftRow)
        ? groceryStoreWarnings(draft.operations, draft.draftRow, await this.groceryStoresFor(run))
        : []),
      ...o.post,
    ];
    const now = this.deps.clock.now().toISOString();
    return Suggestion.parse({
      id: o.id,
      kind: draft.kind,
      status: 'pending',
      version: 0,
      sourceMessageIds: [o.messageId],
      ...(draft.dedupeKey === undefined ? {} : { dedupeKey: draft.dedupeKey }),
      aiOperations: draft.operations,
      operations: draft.operations,
      ...(draft.draftRow === undefined ? {} : { draft: draft.draftRow }),
      opStatus: draft.operations.map((_, index) => ({ index, state: 'todo' })),
      warnings,
      confidence: draft.confidence,
      rulesVersion: run.rules?.version ?? 0,
      modelId: this.deps.suggester.modelId,
      ...(o.event === undefined ? {} : { parsedEvent: o.event }),
      ...(draft.calcioTeam === undefined ? {} : { calcioTeam: draft.calcioTeam }),
      createdAt: now,
      updatedAt: now,
    });
  }

  /** The active parsing rules (version and text), read once per run. */
  private async loadRules(run: RunState): Promise<void> {
    if (run.rules) return;
    const active = await retryable(() => this.deps.rules.getActive());
    run.rules = active ? { version: active.version, text: active.text } : { version: 0 };
  }

  /**
   * What the AI gets besides the request (DESIGN §12): rules, and per tab the vocabulary, recent rows and methods,
   * plus memory hits for a card merchant. Everything but the rules is best-effort: a failed read leaves it out.
   */
  private async context(
    tabs: readonly SpendingTabKey[],
    run: RunState,
    request?: PurchaseEnrichmentRequest,
  ): Promise<SuggestionContext> {
    const vocab: SuggestionContext['vocab'] = {};
    const recentRows: SuggestionContext['recentRows'] = {};
    const methods: SuggestionContext['methods'] = {};
    // Without AI nothing reads the prompt context: skip the Sheets/Meta/memory reads (the duplicate check still reads
    // the tab's rows on its own; `new_category` has nothing to flag on the placeholder category).
    if (!this.deps.suggester.usesAi) return { vocab, recentRows, methods, memory: [] };
    for (const tab of tabs) {
      const lists = await this.listsFor(tab, run);
      if (lists.categories !== undefined) vocab[tab] = lists.categories;
      methods[tab] = lists.methods;
      const rows = await this.sheetRows(tab, run);
      if (rows !== undefined) {
        recentRows[tab] = rows
          .flatMap((r) => (r.result.ok ? [r.result.row as SheetSpendingRow] : []))
          .slice(-AI_EXAMPLE_ROWS);
      }
    }
    return {
      ...(run.rules?.text === undefined ? {} : { rulesText: run.rules.text }),
      vocab,
      recentRows,
      methods,
      memory: request?.source === 'card' ? await this.memoryFor(request.merchantRaw) : [],
    };
  }

  private async memoryFor(merchantRaw: string): Promise<MemoryEntry[]> {
    const normalized = normalizeMerchant(merchantRaw);
    if (normalized === '') return [];
    return this.memoryAt(`merchant#${normalized}`, AI_MEMORY_HITS);
  }

  /** The newest memory entries under `key`; best-effort (a failed read gives none). */
  private async memoryAt(key: string, limit: number): Promise<MemoryEntry[]> {
    try {
      return await this.deps.memory.latest(key, limit);
    } catch (e) {
      if (isFatal(e)) throw e;
      this.deps.logger.warn('sync.ai.memory_unavailable', { error: describeError(e) });
      return [];
    }
  }

  /**
   * The tab's Category and Method lists (`tab-lists.ts`: the sheet's dropdowns, else recent rows / `CARD_ROUTES`;
   * 6 h Meta cache), read once per run. With nothing readable or cached, categories are `undefined` (no
   * `new_category`).
   */
  private async listsFor(tab: SpendingTabKey, run: RunState): Promise<TabLists> {
    const known = run.lists.get(tab);
    if (known) return known;
    const lists = await loadTabLists(this.deps, tab, {
      cardRoutes: this.settings.build.cardRoutes,
      logPrefix: 'sync',
      isFatal,
      describe: describeError,
    });
    run.lists.set(tab, lists);
    return lists;
  }

  /**
   * The "Grocery stores tracked" list (`grocery-stores.ts`: 15-minute Meta cache, stale on a failed read), read once
   * per run and only when needed. Unknown (`undefined`) means no "isn't in the list" warning.
   */
  private async groceryStoresFor(run: RunState): Promise<readonly string[] | undefined> {
    run.groceryStores ??= {
      list: await loadGroceryStores(this.deps, { logPrefix: 'sync', isFatal, describe: describeError }),
    };
    return run.groceryStores.list;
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

  /** The tab's last rows as duplicate-check entries (dates and amounts only). */
  private async sheetEntries(tabKey: TabKey, run: RunState): Promise<ExistingEntry[]> {
    const rows = (await this.sheetRows(tabKey, run)) ?? [];
    return rows.flatMap((r) =>
      r.result.ok
        ? [{ tabKey, date: r.result.row.date, priceCents: r.result.row.priceCents, source: 'sheet' as const }]
        : [],
    );
  }

  /**
   * The reimbursed-row duplicate check for a card purchase's appends (Stage 5c, owner decision D3): the tab's rows,
   * the other spending tab's Venmo rows (self↔partner paybacks, even hand-entered) and the reimbursements the app
   * published. Best-effort: an unreadable tab or listing just leaves that evidence out.
   */
  private async reimbursedWarnings(operations: readonly Operation[], run: RunState): Promise<Warning[]> {
    const tabs = new Set<SpendingTabKey>();
    for (const op of operations) if (isSpendingAppend(op)) tabs.add(op.tabKey);
    if (tabs.size === 0) return [];
    const spendingRows = async (tab: SpendingTabKey) =>
      ((await this.sheetRows(tab, run)) ?? []).flatMap((r) => (r.result.ok ? [r.result.row as SheetSpendingRow] : []));
    const rows: Partial<Record<SpendingTabKey, SheetSpendingRow[]>> = {};
    const known: KnownReimbursement[] = [...(await this.loadReimbursements(run))];
    for (const tab of tabs) {
      rows[tab] = await spendingRows(tab);
      known.push(...sheetReimbursements(tab, await spendingRows(reimbursementEvidenceTab(tab))));
    }
    return reimbursedDuplicateWarnings(operations, rows, known);
  }

  /** Reimbursements the app published recently (`REIMBURSEMENT_LOOKBACK_DAYS`), listed once per run; best-effort. */
  private async loadReimbursements(run: RunState): Promise<KnownReimbursement[]> {
    if (run.reimbursements !== undefined) return run.reimbursements;
    const since = new Date(this.deps.clock.now().getTime() - REIMBURSEMENT_LOOKBACK_DAYS * 86_400_000).toISOString();
    const published: Suggestion[] = [];
    try {
      let cursor: string | undefined;
      let scanned = 0;
      do {
        const page = await this.deps.suggestions.listByStatus('published', { cursor });
        let done = false;
        for (const s of page.items) {
          scanned++;
          if (s.createdAt < since || scanned > REIMBURSEMENT_SCAN_LIMIT) {
            done = true;
            break;
          }
          published.push(s);
        }
        cursor = done ? undefined : page.cursor;
      } while (cursor !== undefined);
    } catch (e) {
      if (isFatal(e)) throw e;
      this.deps.logger.warn('sync.duplicate_check.reimbursements_unavailable', { error: describeError(e) });
    }
    run.reimbursements = appReimbursements(published);
    return run.reimbursements;
  }

  /**
   * The tab's last SHEET_LOOKBACK_ROWS rows, read once per run (duplicate check and AI examples). A read failure
   * skips the sheet duplicate check for that tab this run, and the AI gets no examples from it.
   */
  private async sheetRows(tabKey: TabKey, run: RunState): Promise<SheetRowRead<TabKey>[] | undefined> {
    if (run.sheetRows.has(tabKey)) return run.sheetRows.get(tabKey);
    let rows: SheetRowRead<TabKey>[] | undefined = [];
    try {
      const next = await this.deps.sheets.findNextEmptyRow(tabKey);
      const toRow = next - 1;
      const fromRow = Math.max(2, next - SHEET_LOOKBACK_ROWS);
      if (toRow >= fromRow) rows = await this.deps.sheets.readRows(tabKey, { fromRow, toRow });
    } catch (e) {
      if (isFatal(e)) throw e;
      rows = undefined;
      run.summary.duplicateCheckSkipped.push(tabKey);
      this.deps.logger.warn('sync.duplicate_check.sheet_unavailable', { tabKey, error: describeError(e) });
    }
    run.sheetRows.set(tabKey, rows);
    return rows;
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
      ...(processed.disposition === 'unparsed' && processed.noSuggestion !== undefined
        ? { noSuggestion: processed.noSuggestion }
        : {}),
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

  /**
   * Only a copy linked to suggestions the owner already published or rejected (DESIGN §11). Sync never resolves an
   * email nobody reviewed: `ignored` and `unparsed` ones wait in Needs attention for Dismiss (owner rule, Stage 7b).
   * `email` is the record this run just created, so it can't be resolved yet; the check is kept so every caller uses
   * the same "already resolved" rule (`resolved` set, by any action).
   */
  private async resolveIfDue(email: SourceEmail, processed: Processed, run: RunState): Promise<void> {
    const due =
      email.resolved === undefined &&
      processed.disposition === 'suggested' &&
      processed.created.length === 0 &&
      allSuggestionsResolved(processed.linkTo.map((s) => s.status));
    if (!due) return;
    const { mail, emails, logger, clock } = this.deps;
    try {
      const result = await mail.resolve(email.messageId);
      if (result.status === 'disabled') {
        run.summary.wouldResolve++;
        logger.info('sync.would_resolve', { messageId: email.messageId });
      } else if (result.status === 'resolved') {
        run.summary.resolved++;
        logger.info('sync.resolved', { messageId: email.messageId, action: result.action });
        await emails.update(
          { ...email, resolved: { at: clock.now().toISOString(), action: result.action } },
          email.version,
        );
      } else {
        logger.warn('sync.resolve_skipped', { messageId: email.messageId, reason: 'gone_from_gmail' });
      }
    } catch (e) {
      if (isFatal(e)) throw e;
      logger.warn('sync.resolve_failed', { messageId: email.messageId, error: describeError(e) });
    }
  }
}
