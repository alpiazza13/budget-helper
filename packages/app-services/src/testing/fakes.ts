/**
 * In-memory fakes of every port, for service tests (ARCHITECTURE §10). Synthetic data only. Repositories validate
 * with the contracts' schemas like the real ones, and copy on read/write so tests can't share mutable state.
 */
import {
  SourceEmail,
  Suggestion,
  SyncCursor,
  type CalcioExtraction,
  type DecodedMessage,
  type FallbackExtraction,
  type MemoryEntry,
  type ParsingRules,
  type PurchaseEnrichment,
  type SpendingTabKey,
  type SuggestionStatus,
  type TabKey,
  type VocabCache,
} from '@budget-helper/contracts';
import type {
  CalcioExtractionRequest,
  FallbackRequest,
  PurchaseEnrichmentRequest,
  SheetRowResult,
} from '@budget-helper/domain';
import type { FetchedMessage, MailPort, NewMessageIds, SheetPort, SheetRowRead, TrashResult } from '../ports/google.js';
import type { LogFields, Logger } from '../ports/logger.js';
import {
  AlreadyExistsError,
  NotFoundError,
  VersionConflictError,
  type BlobPort,
  type Clock,
  type EmailsRepo,
  type Lease,
  type LockPort,
  type MemoryRepo,
  type MetaRepo,
  type Page,
  type RulesRepo,
  type SuggestionsRepo,
} from '../ports/persistence.js';
import type { SuggesterPort, SuggestionContext } from '../ports/suggester.js';

/** Deep copy of plain JSON data (app-services has no DOM/Node types, so no structuredClone). */
const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export class FakeClock implements Clock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

export class FakeEmails implements EmailsRepo {
  readonly items = new Map<string, SourceEmail>();
  failCreate: ((e: SourceEmail) => Error | undefined) | undefined;

  get(id: string) {
    return Promise.resolve(copy(this.items.get(id)));
  }
  exists(id: string) {
    return Promise.resolve(this.items.has(id));
  }
  create(email: SourceEmail) {
    const err = this.failCreate?.(email);
    if (err) return Promise.reject(err);
    if (this.items.has(email.messageId)) return Promise.reject(new AlreadyExistsError('SourceEmail'));
    this.items.set(email.messageId, SourceEmail.parse(copy(email)));
    return Promise.resolve();
  }
  update(next: SourceEmail, expectedVersion: number) {
    const cur = this.items.get(next.messageId);
    if (!cur) return Promise.reject(new NotFoundError('SourceEmail'));
    if (cur.version !== expectedVersion) return Promise.reject(new VersionConflictError('SourceEmail'));
    const stored = SourceEmail.parse({ ...copy(next), version: expectedVersion + 1 });
    this.items.set(next.messageId, stored);
    return Promise.resolve(copy(stored));
  }
  listByDisposition(disposition: SourceEmail['disposition']): Promise<Page<SourceEmail>> {
    return Promise.resolve({ items: [...this.items.values()].filter((e) => e.disposition === disposition).map(copy) });
  }
}

export class FakeSuggestions implements SuggestionsRepo {
  readonly items = new Map<string, Suggestion>();
  /** Simulates the eventually consistent GSI: ids hidden from `findByDedupeKey` until `catchUp()`. */
  indexLag = false;
  private readonly unindexed = new Set<string>();
  /** Called before each update; return an error to simulate a lost write race. */
  beforeUpdate: ((s: Suggestion) => Error | undefined) | undefined;

  get(id: string) {
    return Promise.resolve(copy(this.items.get(id)));
  }
  create(s: Suggestion) {
    if (this.items.has(s.id)) return Promise.reject(new AlreadyExistsError('Suggestion'));
    this.items.set(s.id, Suggestion.parse(copy(s)));
    if (this.indexLag) this.unindexed.add(s.id);
    return Promise.resolve();
  }
  update(next: Suggestion, expectedVersion: number) {
    const err = this.beforeUpdate?.(next);
    if (err) return Promise.reject(err);
    const cur = this.items.get(next.id);
    if (!cur) return Promise.reject(new NotFoundError('Suggestion'));
    if (cur.version !== expectedVersion) return Promise.reject(new VersionConflictError('Suggestion'));
    const stored = Suggestion.parse({ ...copy(next), version: expectedVersion + 1 });
    this.items.set(next.id, stored);
    return Promise.resolve(copy(stored));
  }
  listByStatus(status: SuggestionStatus): Promise<Page<Suggestion>> {
    return Promise.resolve({ items: [...this.items.values()].filter((s) => s.status === status).map(copy) });
  }
  findByDedupeKey(key: string) {
    return Promise.resolve(
      [...this.items.values()].filter((s) => s.dedupeKey === key && !this.unindexed.has(s.id)).map(copy),
    );
  }
  catchUp(): void {
    this.unindexed.clear();
  }
  /** Set a stored suggestion's status directly (as a later publish/reject would). */
  setStatus(id: string, status: SuggestionStatus): void {
    const cur = this.items.get(id);
    if (cur) this.items.set(id, { ...cur, status, version: cur.version + 1 });
  }
}

export class FakeMeta implements MetaRepo {
  cursor: SyncCursor | undefined;
  getSyncCursor() {
    return Promise.resolve(copy(this.cursor));
  }
  putSyncCursor(c: SyncCursor) {
    this.cursor = SyncCursor.parse(copy(c));
    return Promise.resolve();
  }
  readonly aiUsage = new Map<string, number>();
  failAiUsage: Error | undefined;
  takeAiCall(date: string, max: number) {
    if (this.failAiUsage) return Promise.reject(this.failAiUsage);
    const calls = this.aiUsage.get(date) ?? 0;
    if (calls >= max) return Promise.resolve(false);
    this.aiUsage.set(date, calls + 1);
    return Promise.resolve(true);
  }
  getAiUsage(date: string) {
    const calls = this.aiUsage.get(date);
    return Promise.resolve(calls === undefined ? undefined : { date, calls });
  }
  readonly vocab = new Map<TabKey, VocabCache>();
  getVocab(tabKey: TabKey) {
    return Promise.resolve(copy(this.vocab.get(tabKey)));
  }
  putVocab(v: VocabCache) {
    this.vocab.set(v.tabKey, copy(v));
    return Promise.resolve();
  }
  listMigrations() {
    return Promise.resolve([]);
  }
  recordMigration() {
    return Promise.resolve();
  }
}

export class FakeMemory implements Pick<MemoryRepo, 'latest'> {
  readonly entries = new Map<string, MemoryEntry[]>();
  readonly keys: string[] = [];
  latest(key: string, limit = 5) {
    this.keys.push(key);
    return Promise.resolve(copy((this.entries.get(key) ?? []).slice(0, limit)));
  }
}

export class FakeRules implements Pick<RulesRepo, 'getActive'> {
  active: ParsingRules | undefined;
  getActive() {
    return Promise.resolve(copy(this.active));
  }
}

export class FakeLock implements LockPort {
  readonly held = new Map<string, Lease>();
  /** Make the next renew fail (the lease was lost). */
  loseOnRenew = false;
  private n = 0;
  constructor(private readonly clock: Clock) {}

  acquire(name: string, ttlMs: number) {
    const cur = this.held.get(name);
    if (cur && cur.expiresAt > this.clock.now().getTime()) return Promise.resolve(undefined);
    const lease = { name, owner: `o${++this.n}`, expiresAt: this.clock.now().getTime() + ttlMs };
    this.held.set(name, lease);
    return Promise.resolve(lease);
  }
  renew(lease: Lease, ttlMs: number) {
    const cur = this.held.get(lease.name);
    if (this.loseOnRenew || cur?.owner !== lease.owner) return Promise.resolve(undefined);
    const next = { ...lease, expiresAt: this.clock.now().getTime() + ttlMs };
    this.held.set(lease.name, next);
    return Promise.resolve(next);
  }
  release(lease: Lease) {
    if (this.held.get(lease.name)?.owner !== lease.owner) return Promise.resolve(false);
    this.held.delete(lease.name);
    return Promise.resolve(true);
  }
  forceRelease(name: string) {
    return Promise.resolve(this.held.delete(name));
  }
}

/** Stores bodies as given; sync writes strings. */
export class FakeBlobs implements BlobPort {
  readonly items = new Map<string, Uint8Array | string>();
  put(key: string, body: Uint8Array | string) {
    this.items.set(key, body);
    return Promise.resolve();
  }
  get(key: string) {
    const v = this.items.get(key);
    return Promise.resolve(typeof v === 'string' ? Uint8Array.from(v, (c) => c.charCodeAt(0) & 0xff) : v);
  }
}

/** A mailbox: messages by id, plus what the next listing returns. */
export class FakeMail implements MailPort {
  readonly messages = new Map<string, FetchedMessage>();
  /** IDs and cursor returned by the next `listNewMessageIds` / `listMessageIdsSince`. */
  listing: { ids: string[]; nextHistoryId: string } = { ids: [], nextHistoryId: '1' };
  historyExpired = false;
  readonly calls: { method: string; arg?: unknown }[] = [];
  readonly trashed: string[] = [];
  trashEnabled = false;
  /** Throw from a method to simulate a Gmail failure. */
  fail: Partial<Record<'list' | 'get' | 'trash', ((id?: string) => Error | undefined) | undefined>> = {};

  add(message: DecodedMessage, labelIds: string[] = ['INBOX']): void {
    this.messages.set(message.id, { message, threadId: `t-${message.id}`, historyId: '5', labelIds });
  }
  currentHistoryId() {
    return Promise.resolve(this.listing.nextHistoryId);
  }
  listNewMessageIds(input: { historyId: string; fallbackSince: Date }): Promise<NewMessageIds> {
    this.calls.push({ method: 'listNewMessageIds', arg: input });
    const err = this.fail.list?.();
    if (err) return Promise.reject(err);
    return Promise.resolve({ ...copy(this.listing), usedFallback: this.historyExpired });
  }
  listMessageIdsSince(since: Date) {
    this.calls.push({ method: 'listMessageIdsSince', arg: since });
    const err = this.fail.list?.();
    if (err) return Promise.reject(err);
    return Promise.resolve(copy(this.listing));
  }
  /** IDs passed to getMessage, in order. */
  readonly fetched: string[] = [];
  getMessage(id: string) {
    this.fetched.push(id);
    const err = this.fail.get?.(id);
    if (err) return Promise.reject(err);
    return Promise.resolve(copy(this.messages.get(id)));
  }
  trash(id: string): Promise<TrashResult> {
    const err = this.fail.trash?.(id);
    if (err) return Promise.reject(err);
    if (!this.trashEnabled) return Promise.resolve('disabled');
    this.trashed.push(id);
    return Promise.resolve('trashed');
  }
}

/** Sheet rows per tab, as (date, priceCents[, category]) starting at row 2, plus each tab's category vocabulary. */
export class FakeSheets implements Pick<SheetPort, 'findNextEmptyRow' | 'readRows' | 'readCategoryVocab'> {
  readonly rows = new Map<TabKey, { date: string; priceCents: number; category?: string }[]>();
  readonly vocab = new Map<SpendingTabKey, string[]>();
  fail: Error | undefined;
  failVocab: Error | undefined;
  readonly reads: TabKey[] = [];
  readonly vocabReads: SpendingTabKey[] = [];

  readCategoryVocab(tabKey: SpendingTabKey) {
    this.vocabReads.push(tabKey);
    if (this.failVocab) return Promise.reject(this.failVocab);
    return Promise.resolve([...(this.vocab.get(tabKey) ?? [])]);
  }

  findNextEmptyRow(tabKey: TabKey) {
    if (this.fail) return Promise.reject(this.fail);
    return Promise.resolve(2 + (this.rows.get(tabKey)?.length ?? 0));
  }
  readRows<K extends TabKey>(tabKey: K, range: { fromRow: number; toRow: number }): Promise<SheetRowRead<K>[]> {
    this.reads.push(tabKey);
    const rows = this.rows.get(tabKey) ?? [];
    const out: SheetRowRead<K>[] = [];
    for (let n = range.fromRow; n <= range.toRow; n++) {
      const r = rows[n - 2];
      if (!r) continue;
      const row = { date: r.date, description: 'x', category: r.category ?? '', method: '', priceCents: r.priceCents };
      out.push({ rowNumber: n, result: { ok: true, row } as unknown as SheetRowResult<K> });
    }
    return Promise.resolve(out);
  }
}

/** Deterministic suggester recording what it was asked. */
export class StubSuggester implements SuggesterPort {
  readonly modelId = 'stub';
  /** Behaves like an AI suggester by default (counted against the limits); set `false` to act like `SUGGESTER=off`. */
  usesAi = true;
  readonly purchaseCalls: PurchaseEnrichmentRequest[] = [];
  readonly fallbackCalls: FallbackRequest[] = [];
  readonly contexts: SuggestionContext[] = [];
  fail: Error | undefined;
  /** What `fallbackExtract` answers (default: not budget-related). */
  fallbackAnswer: FallbackExtraction = { relevant: false, confidence: 0.9 };
  failFallback: Error | undefined;
  /** The category `enrichPurchase` answers (default: the placeholder). */
  category = 'Uncategorized';
  enrichPurchase(input: PurchaseEnrichmentRequest, context: SuggestionContext): Promise<PurchaseEnrichment> {
    this.purchaseCalls.push(input);
    this.contexts.push(context);
    if (this.fail) return Promise.reject(this.fail);
    const description = input.source === 'card' ? input.merchantRaw : input.note || 'Venmo';
    return Promise.resolve({ description, category: this.category, confidence: 0.5 });
  }
  extractCalcio(input: CalcioExtractionRequest): Promise<CalcioExtraction> {
    if (this.fail) return Promise.reject(this.fail);
    return Promise.resolve({
      date: input.sentDate,
      durationMinutes: 0,
      teamOrEvent: '',
      notes: input.text.slice(0, 500),
      confidence: 0,
    });
  }
  fallbackExtract(input: FallbackRequest, context: SuggestionContext): Promise<FallbackExtraction> {
    this.fallbackCalls.push(input);
    this.contexts.push(context);
    if (this.failFallback) return Promise.reject(this.failFallback);
    return Promise.resolve(copy(this.fallbackAnswer));
  }
}

export class CapturingLogger implements Logger {
  readonly lines: { level: string; event: string; fields?: LogFields | undefined }[] = [];
  info(event: string, fields?: LogFields) {
    this.lines.push({ level: 'info', event, fields });
  }
  warn(event: string, fields?: LogFields) {
    this.lines.push({ level: 'warn', event, fields });
  }
  error(event: string, fields?: LogFields) {
    this.lines.push({ level: 'error', event, fields });
  }
}
