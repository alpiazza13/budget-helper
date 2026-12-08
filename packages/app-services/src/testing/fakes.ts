/**
 * In-memory fakes of every port, for service tests (ARCHITECTURE §10). Synthetic data only. Repositories validate
 * with the contracts' schemas like the real ones, and copy on read/write so tests can't share mutable state.
 */
import {
  GroceryStoresCache,
  Interaction,
  MemoryEntry,
  SourceEmail,
  Suggestion,
  SyncCursor,
  type CalcioRow,
  type MfaMoneyRow,
  type MfaOwesHeaders,
  type SpendingRow,
  type SyncRequest,
  type CalcioExtraction,
  type DecodedMessage,
  type FallbackExtraction,
  type ParsingRules,
  type PurchaseEnrichment,
  type ResolveAction,
  type SpendingTabKey,
  type SuggestionStatus,
  type TabKey,
  type VocabCache,
} from '@budget-helper/contracts';
import {
  TABS,
  headersMatch,
  placeholderCalcio,
  tabHeaders,
  type CalcioExtractionRequest,
  type FallbackRequest,
  type PurchaseEnrichmentRequest,
  type RowFor,
  type SheetRowResult,
} from '@budget-helper/domain';
import {
  RowNotEmptyError,
  SchemaMismatchError,
  type FetchedMessage,
  type MailPort,
  type NewMessageIds,
  type DropdownList,
  type DropdownLists,
  type GroceryStoresRead,
  type SheetColumn,
  type SheetPort,
  type SheetRowRead,
  type ResolveResult,
} from '../ports/google.js';
import type { SyncTrigger } from '../ports/sync-trigger.js';
import type { LogFields, Logger } from '../ports/logger.js';
import {
  AlreadyExistsError,
  NotFoundError,
  VersionConflictError,
  type BlobPort,
  type Clock,
  type EmailListFilter,
  type EmailsRepo,
  type InteractionsRepo,
  type Lease,
  type LockPort,
  type MemoryRepo,
  type MetaRepo,
  type Page,
  type PageRequest,
  type RulesRepo,
  type SuggestionListFilter,
  type SuggestionsRepo,
} from '../ports/persistence.js';
import type { CalcioContext, SuggesterPort, SuggestionContext } from '../ports/suggester.js';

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
  /** Called before each update: return an error to simulate a crash, or change `items` to simulate a racing write. */
  beforeUpdate: ((e: SourceEmail) => Error | undefined) | undefined;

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
    const err = this.beforeUpdate?.(next);
    if (err) return Promise.reject(err);
    const cur = this.items.get(next.messageId);
    if (!cur) return Promise.reject(new NotFoundError('SourceEmail'));
    if (cur.version !== expectedVersion) return Promise.reject(new VersionConflictError('SourceEmail'));
    const stored = SourceEmail.parse({ ...copy(next), version: expectedVersion + 1 });
    this.items.set(next.messageId, stored);
    return Promise.resolve(copy(stored));
  }
  /** Everything on one page (no cursor), newest first like the real index. */
  listByDisposition(
    disposition: SourceEmail['disposition'],
    _page?: PageRequest,
    filter: EmailListFilter = {},
  ): Promise<Page<SourceEmail>> {
    const items = [...this.items.values()]
      .filter((e) => e.disposition === disposition)
      .filter((e) => filter.dismissed === undefined || (e.dismissedAt !== undefined) === filter.dismissed)
      .sort((a, b) => b.internalDate - a.internalDate);
    return Promise.resolve({ items: items.map(copy) });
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
  /** Everything on one page (no cursor), newest `createdAt` first like the real index. */
  listByStatus(
    status: SuggestionStatus,
    _page?: PageRequest,
    filter: SuggestionListFilter = {},
  ): Promise<Page<Suggestion>> {
    const items = [...this.items.values()]
      .filter((s) => s.status === status && (filter.askPartner !== true || s.askPartner !== undefined))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return Promise.resolve({ items: items.map(copy) });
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
  syncRequest: SyncRequest | undefined;
  takeSyncRequest(request: SyncRequest, notAfter: string) {
    if (this.syncRequest && this.syncRequest.requestedAt > notAfter) return Promise.resolve(false);
    this.syncRequest = copy(request);
    return Promise.resolve(true);
  }
  getSyncRequest() {
    return Promise.resolve(copy(this.syncRequest));
  }
  readonly vocab = new Map<TabKey, VocabCache>();
  getVocab(tabKey: TabKey) {
    return Promise.resolve(copy(this.vocab.get(tabKey)));
  }
  putVocab(v: VocabCache) {
    this.vocab.set(v.tabKey, copy(v));
    return Promise.resolve();
  }
  groceryStores: GroceryStoresCache | undefined;
  failGroceryStoresWrite: Error | undefined;
  getGroceryStores() {
    return Promise.resolve(copy(this.groceryStores));
  }
  putGroceryStores(c: GroceryStoresCache) {
    if (this.failGroceryStoresWrite) return Promise.reject(this.failGroceryStoresWrite);
    this.groceryStores = GroceryStoresCache.parse(copy(c));
    return Promise.resolve();
  }
  listMigrations() {
    return Promise.resolve([]);
  }
  recordMigration() {
    return Promise.resolve();
  }
}

export class FakeMemory implements MemoryRepo {
  readonly entries = new Map<string, MemoryEntry[]>();
  readonly keys: string[] = [];
  latest(key: string, limit = 5) {
    this.keys.push(key);
    return Promise.resolve(copy((this.entries.get(key) ?? []).slice(0, limit)));
  }
  put(entry: MemoryEntry) {
    const list = this.entries.get(entry.key) ?? [];
    this.entries.set(entry.key, [MemoryEntry.parse(copy(entry)), ...list]);
    return Promise.resolve();
  }
}

export class FakeInteractions implements InteractionsRepo {
  readonly items: Interaction[] = [];
  append(i: Interaction) {
    this.items.push(Interaction.parse(copy(i)));
    return Promise.resolve();
  }
  listForSuggestion(id: string) {
    return Promise.resolve(this.items.filter((i) => i.suggestionId === id).map(copy));
  }
}

export class FakeRulesRepo implements RulesRepo {
  readonly versions: ParsingRules[] = [];
  getActive() {
    return Promise.resolve(copy(this.versions.find((r) => r.active)));
  }
  getVersion(version: number) {
    return Promise.resolve(copy(this.versions.find((r) => r.version === version)));
  }
  list() {
    return Promise.resolve([...this.versions].reverse().map(copy));
  }
  createVersion(input: { text: string; createdBy: string; createdAt: string }) {
    for (const r of this.versions) r.active = false;
    const next: ParsingRules = { ruleset: 'default', version: this.versions.length + 1, active: true, ...input };
    this.versions.push(next);
    return Promise.resolve(copy(next));
  }
}

type AnyRow = SpendingRow | CalcioRow | MfaMoneyRow;

/**
 * Placeholder `MFA_MONEY_OWES_HEADERS` for tests (the real ones name people, ADR-0032): the owner is owed in two
 * columns, so "First Last" is the default payer.
 */
export const TEST_MFA_OWES_HEADERS: MfaOwesHeaders = [
  'Partner Name owes First Last',
  'Friend One owes First Last',
  'Partner Name owes Friend One',
];

/** A tab's dropdown options as tests set them; a column left out has no dropdown (`no_table`). */
export interface FakeDropdowns {
  category?: string[];
  method?: string[];
}

function fakeDropdownLists(d: FakeDropdowns | undefined): DropdownLists {
  const list = (options: string[] | undefined): DropdownList =>
    options === undefined ? { ok: false, reason: 'no_table' } : { ok: true, options: [...options] };
  return { category: list(d?.category), method: list(d?.method) };
}

/**
 * A spreadsheet in memory with the full `SheetPort`: rows start at row 2 (`undefined` = empty row), headers default to
 * the tab registry's. `writeCell` supports the price column (E) of spending tabs, the only cell publishing writes.
 * Hooks simulate failures: `beforeWrite` throws before anything is written, `afterWrite` after the write landed (a
 * lost response).
 */
export class FakeSheetBook implements SheetPort {
  readonly mfaOwesHeaders: MfaOwesHeaders = TEST_MFA_OWES_HEADERS;
  readonly tabs = new Map<TabKey, (AnyRow | undefined)[]>();
  readonly headers = new Map<TabKey, string[]>();
  readonly writes: { tabKey: TabKey; rowNumber: number; kind: 'row' | 'cell' }[] = [];
  beforeWrite: ((tabKey: TabKey, rowNumber: number) => Error | undefined) | undefined;
  afterWrite: ((tabKey: TabKey, rowNumber: number) => Error | undefined) | undefined;
  failReads: Error | undefined;
  /** Each spending tab's Table dropdowns; none by default (the lists then come from the rows and CARD_ROUTES). */
  readonly dropdowns = new Map<SpendingTabKey, FakeDropdowns>();

  readDropdownLists(tabKey: SpendingTabKey): Promise<DropdownLists> {
    if (this.failReads) return Promise.reject(this.failReads);
    return Promise.resolve(fakeDropdownLists(this.dropdowns.get(tabKey)));
  }

  /** The "Grocery stores tracked" answer; not configured by default. */
  groceryStores: GroceryStoresRead = { ok: false, reason: 'not_configured' };
  readGroceryStores(): Promise<GroceryStoresRead> {
    if (this.failReads) return Promise.reject(this.failReads);
    return Promise.resolve(copy(this.groceryStores));
  }

  rowsOf(tabKey: TabKey): (AnyRow | undefined)[] {
    let rows = this.tabs.get(tabKey);
    if (!rows) {
      rows = [];
      this.tabs.set(tabKey, rows);
    }
    return rows;
  }
  /** Put a row at `rowNumber` directly, as someone typing into the sheet. */
  type(tabKey: TabKey, rowNumber: number, row: AnyRow | undefined): void {
    this.rowsOf(tabKey)[rowNumber - 2] = copy(row);
  }
  row(tabKey: TabKey, rowNumber: number): AnyRow | undefined {
    return copy(this.rowsOf(tabKey)[rowNumber - 2]);
  }
  /** Non-empty rows. */
  count(tabKey: TabKey): number {
    return this.rowsOf(tabKey).filter((r) => r !== undefined).length;
  }

  readHeader(tabKey: TabKey) {
    if (this.failReads) return Promise.reject(this.failReads);
    return Promise.resolve([...(this.headers.get(tabKey) ?? tabHeaders(tabKey, this.mfaOwesHeaders) ?? [])]);
  }
  readRows<K extends TabKey>(tabKey: K, range: { fromRow: number; toRow: number }): Promise<SheetRowRead<K>[]> {
    if (this.failReads) return Promise.reject(this.failReads);
    const out: SheetRowRead<K>[] = [];
    for (let n = range.fromRow; n <= range.toRow; n++) {
      const r = this.rowsOf(tabKey)[n - 2];
      if (r) out.push({ rowNumber: n, result: { ok: true, row: copy(r) } as unknown as SheetRowResult<K> });
    }
    return Promise.resolve(out);
  }
  findNextEmptyRow(tabKey: TabKey) {
    if (this.failReads) return Promise.reject(this.failReads);
    const rows = this.rowsOf(tabKey);
    let last = rows.length;
    while (last > 0 && rows[last - 1] === undefined) last--;
    return Promise.resolve(last + 2);
  }
  private async guard(tabKey: TabKey, rowNumber: number): Promise<void> {
    const header = await this.readHeader(tabKey);
    if (!headersMatch(tabKey, header, this.mfaOwesHeaders)) throw new SchemaMismatchError(tabKey);
    const err = this.beforeWrite?.(tabKey, rowNumber);
    if (err) throw err;
  }
  async writeRow<K extends TabKey>(tabKey: K, rowNumber: number, row: RowFor<K>): Promise<void> {
    await this.guard(tabKey, rowNumber);
    if (this.rowsOf(tabKey)[rowNumber - 2] !== undefined) throw new RowNotEmptyError(tabKey, rowNumber);
    this.type(tabKey, rowNumber, TABS[tabKey].rowSchema.parse(row));
    this.writes.push({ tabKey, rowNumber, kind: 'row' });
    const err = this.afterWrite?.(tabKey, rowNumber);
    if (err) throw err;
  }
  async writeCell(tabKey: TabKey, rowNumber: number, column: SheetColumn, value: number | string): Promise<void> {
    await this.guard(tabKey, rowNumber);
    const cur = this.rowsOf(tabKey)[rowNumber - 2];
    if (tabKey === 'calcio' || column !== 'E' || typeof value !== 'number' || !cur) {
      throw new Error('FakeSheetBook.writeCell only supports the price of an existing spending row');
    }
    this.type(tabKey, rowNumber, { ...cur, priceCents: Math.round(value * 100) });
    this.writes.push({ tabKey, rowNumber, kind: 'cell' });
    const err = this.afterWrite?.(tabKey, rowNumber);
    if (err) throw err;
  }
  readCategoryVocab(tabKey: SpendingTabKey) {
    if (this.failReads) return Promise.reject(this.failReads);
    const counts = new Map<string, number>();
    for (const r of this.rowsOf(tabKey)) {
      if (r && 'category' in r && r.category !== '') counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    }
    return Promise.resolve([...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c));
  }
}

/** Records the run IDs it was asked to start. */
export class FakeSyncTrigger implements SyncTrigger {
  readonly started: string[] = [];
  fail: Error | undefined;
  start(runId: string) {
    if (this.fail) return Promise.reject(this.fail);
    this.started.push(runId);
    return Promise.resolve();
  }
}

/** Sequential ULID-shaped IDs for tests. */
export function testIds(prefix = '01J'): () => string {
  let n = 0;
  return () => `${prefix}${String(++n).padStart(26 - prefix.length, '0')}`;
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
    // The same rule as DynamoLeaseLock's LockName, so a name the real lock refuses fails in tests too.
    if (!/^[a-z0-9][a-z0-9:_-]{0,99}$/.test(name)) return Promise.reject(new Error(`invalid lock name: ${name}`));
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
  /** Make `get` fail (a storage outage). */
  failGet: Error | undefined;
  put(key: string, body: Uint8Array | string) {
    this.items.set(key, body);
    return Promise.resolve();
  }
  get(key: string) {
    if (this.failGet) return Promise.reject(this.failGet);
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
  /** Every message `resolve` was called for, in every mode (`none` included): what the callers decided is done. */
  readonly resolveCalls: string[] = [];
  /** Messages actually acted on (`label` or `trash`), in order. */
  readonly resolved: { id: string; action: 'label' | 'trash' }[] = [];
  /** `GMAIL_RESOLVE_ACTION`; `none` by default, like local dev. */
  resolveAction: ResolveAction = 'none';
  /** Messages deleted from Gmail meanwhile: `resolve` answers `not_found` (outside `none`). */
  readonly gone = new Set<string>();
  /** Throw from a method to simulate a Gmail failure. */
  fail: Partial<Record<'list' | 'get' | 'resolve', ((id?: string) => Error | undefined) | undefined>> = {};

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
  /** IDs that `trash` moved to Trash (a view of `resolved`). */
  get trashed(): string[] {
    return this.resolved.filter((r) => r.action === 'trash').map((r) => r.id);
  }
  resolve(id: string): Promise<ResolveResult> {
    this.resolveCalls.push(id);
    const action = this.resolveAction;
    // Like the adapter: `none` makes no request, so it can't fail.
    if (action === 'none') return Promise.resolve({ status: 'disabled' });
    const err = this.fail.resolve?.(id);
    if (err) return Promise.reject(err);
    if (this.gone.has(id)) return Promise.resolve({ status: 'not_found' });
    this.resolved.push({ id, action });
    return Promise.resolve({ status: 'resolved', action });
  }
}

/** Sheet rows per tab, as (date, priceCents[, category]) starting at row 2, plus each tab's category vocabulary. */
export class FakeSheets implements Pick<
  SheetPort,
  'findNextEmptyRow' | 'readRows' | 'readCategoryVocab' | 'readDropdownLists' | 'readGroceryStores'
> {
  /** The "Grocery stores tracked" answer; not configured by default. */
  groceryStores: GroceryStoresRead = { ok: false, reason: 'not_configured' };
  failGroceryStores: Error | undefined;
  groceryStoresReads = 0;
  readGroceryStores(): Promise<GroceryStoresRead> {
    this.groceryStoresReads++;
    if (this.failGroceryStores) return Promise.reject(this.failGroceryStores);
    return Promise.resolve(copy(this.groceryStores));
  }
  /** Rows per tab; calcio rows also take `location` and `notes`, spending rows `method`. */
  readonly rows = new Map<
    TabKey,
    { date: string; priceCents: number; category?: string; method?: string; location?: string; notes?: string }[]
  >();
  readonly vocab = new Map<SpendingTabKey, string[]>();
  /** Each spending tab's Table dropdowns; none by default. */
  readonly dropdowns = new Map<SpendingTabKey, FakeDropdowns>();
  fail: Error | undefined;
  failVocab: Error | undefined;
  failDropdowns: Error | undefined;
  readonly reads: TabKey[] = [];
  readonly vocabReads: SpendingTabKey[] = [];
  readonly dropdownReads: SpendingTabKey[] = [];

  readDropdownLists(tabKey: SpendingTabKey): Promise<DropdownLists> {
    this.dropdownReads.push(tabKey);
    if (this.failDropdowns) return Promise.reject(this.failDropdowns);
    return Promise.resolve(fakeDropdownLists(this.dropdowns.get(tabKey)));
  }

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
      const row =
        tabKey === 'calcio'
          ? {
              date: r.date,
              durationMinutes: 45,
              location: r.location ?? '',
              priceCents: r.priceCents,
              notes: r.notes ?? '',
            }
          : {
              date: r.date,
              description: 'x',
              category: r.category ?? '',
              method: r.method ?? '',
              priceCents: r.priceCents,
            };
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
  /** Per `enrichPurchase` call, in order: an error to throw, or `undefined` to answer. Once empty, `fail` applies. */
  readonly failEach: (Error | undefined)[] = [];
  /** What `fallbackExtract` answers (default: not budget-related). */
  fallbackAnswer: FallbackExtraction = { relevant: false, confidence: 0.9 };
  failFallback: Error | undefined;
  /** The category `enrichPurchase` answers (default: the placeholder). */
  category = 'Uncategorized';
  /** The description `enrichPurchase` answers (default: the merchant text or Venmo note), and its period. */
  description: string | undefined;
  period: string | undefined;
  enrichPurchase(input: PurchaseEnrichmentRequest, context: SuggestionContext): Promise<PurchaseEnrichment> {
    this.purchaseCalls.push(input);
    this.contexts.push(context);
    const next = this.failEach.length > 0 ? this.failEach.shift() : this.fail;
    if (next) return Promise.reject(next);
    const description = this.description ?? (input.source === 'card' ? input.merchantRaw : input.note || 'Venmo');
    return Promise.resolve({
      description,
      category: this.category,
      ...(this.period === undefined ? {} : { period: this.period }),
      confidence: 0.5,
    });
  }
  readonly calcioCalls: { input: CalcioExtractionRequest; context: CalcioContext }[] = [];
  /** What `extractCalcio` answers (default: the placeholders). */
  calcioAnswer: CalcioExtraction | undefined;
  extractCalcio(input: CalcioExtractionRequest, context: CalcioContext): Promise<CalcioExtraction> {
    this.calcioCalls.push({ input, context });
    if (this.fail) return Promise.reject(this.fail);
    return Promise.resolve(this.calcioAnswer ? copy(this.calcioAnswer) : placeholderCalcio(input));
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
