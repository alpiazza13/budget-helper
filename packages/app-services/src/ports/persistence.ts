/*
 * Persistence ports (ARCHITECTURE §2). Implemented by packages/adapters (DynamoDB, filesystem/S3); the services in
 * this package only ever see these interfaces, so their tests use in-memory fakes.
 *
 * Every method validates with zod (in the adapter) on write and on read; a stored item whose `schemaVersion` isn't
 * the current one is refused (ADR-0015).
 */
import type {
  AiUsage,
  AppliedMigration,
  EmailDisposition,
  GroceryStoresCache,
  Interaction,
  MemoryEntry,
  ParsingRules,
  SourceEmail,
  Suggestion,
  SuggestionStatus,
  SyncCursor,
  SyncRequest,
  TabKey,
  User,
  VocabCache,
} from '@budget-helper/contracts';

/** One page of a listing. Pass `cursor` back to get the next page; absent on the last page. */
export interface Page<T> {
  items: T[];
  cursor?: string;
}

export interface PageRequest {
  limit?: number | undefined;
  /** From a previous page; `undefined` means the first page. */
  cursor?: string | undefined;
}

/** A conditional write lost: the item changed since it was read (optimistic concurrency, DESIGN §10). */
export class VersionConflictError extends Error {
  override readonly name = 'VersionConflictError';
  constructor(readonly entity: string) {
    super(`${entity} was changed by someone else`);
  }
}

/** An update targeted an item that isn't stored. */
export class NotFoundError extends Error {
  override readonly name = 'NotFoundError';
  constructor(readonly entity: string) {
    super(`${entity} not found`);
  }
}

/** A create found an item with the same key already stored. */
export class AlreadyExistsError extends Error {
  override readonly name = 'AlreadyExistsError';
  constructor(readonly entity: string) {
    super(`${entity} already exists`);
  }
}

export interface UsersRepo {
  get(email: string): Promise<User | undefined>;
  /** Insert or replace. */
  put(user: User): Promise<void>;
  /**
   * Set `lastLoginAt` on an existing user. Returns false (and creates nothing) if the user no longer exists, or is
   * stored at another schema version (`get` would already have refused that one: run `pnpm migrate`).
   */
  recordLogin(email: string, at: string): Promise<boolean>;
  /** Returns whether a user was removed. */
  remove(email: string): Promise<boolean>;
  list(): Promise<User[]>;
}

export interface EmailsRepo {
  get(messageId: string): Promise<SourceEmail | undefined>;
  exists(messageId: string): Promise<boolean>;
  /** @throws AlreadyExistsError if the message is already stored (idempotent ingest relies on this). */
  create(email: SourceEmail): Promise<void>;
  /**
   * Store `next` only if the stored `version` still equals `expectedVersion`; the stored version becomes
   * `expectedVersion + 1` and the stored email is returned.
   * @throws VersionConflictError if it changed, NotFoundError if it isn't stored.
   */
  update(next: SourceEmail, expectedVersion: number): Promise<SourceEmail>;
  /**
   * Newest `internalDate` first. `filter.dismissed`: only emails dismissed (`true`) or not (`false`); absent: all.
   * A filtered page may hold fewer than `limit` emails even when more follow (keep paging while `cursor` is set).
   */
  listByDisposition(
    disposition: EmailDisposition,
    page?: PageRequest,
    filter?: EmailListFilter,
  ): Promise<Page<SourceEmail>>;
}

export interface EmailListFilter {
  dismissed?: boolean | undefined;
}

export interface SuggestionListFilter {
  askPartner?: boolean | undefined;
}

/**
 * How many suggestions of one status a filtered listing reads per request, at most. The pending list holds only what
 * is unreviewed (MAX_PENDING_COUNT counts up to 1000 too), so in practice a page is never cut short.
 */
export const ASK_PARTNER_SCAN_LIMIT = 1000;

export interface SuggestionsRepo {
  get(id: string): Promise<Suggestion | undefined>;
  /** @throws AlreadyExistsError */
  create(suggestion: Suggestion): Promise<void>;
  /**
   * Store `next` only if the stored `version` still equals `expectedVersion`. The stored version becomes
   * `expectedVersion + 1` (whatever `next.version` says); the stored suggestion is returned.
   * @throws VersionConflictError if it changed, NotFoundError if it isn't stored.
   */
  update(next: Suggestion, expectedVersion: number): Promise<Suggestion>;
  /**
   * Newest `createdAt` first. `filter.askPartner`: only suggestions flagged "Ask partner" (item 4 before Stage 8); the
   * page is filled from the status's listing, so it may be short while `cursor` is set only past
   * `ASK_PARTNER_SCAN_LIMIT` suggestions of that status.
   */
  listByStatus(status: SuggestionStatus, page?: PageRequest, filter?: SuggestionListFilter): Promise<Page<Suggestion>>;
  /**
   * Suggestions with this dedupe key. Reads a secondary index, which can lag a write by a moment: a caller that
   * creates and looks up keys in the same run must also remember what it created.
   */
  findByDedupeKey(dedupeKey: string): Promise<Suggestion[]>;
}

export interface InteractionsRepo {
  append(interaction: Interaction): Promise<void>;
  /** Oldest first. */
  listForSuggestion(suggestionId: string): Promise<Interaction[]>;
}

export interface MemoryRepo {
  put(entry: MemoryEntry): Promise<void>;
  /** Newest first. */
  latest(key: string, limit?: number): Promise<MemoryEntry[]>;
}

export interface RulesRepo {
  /** The active version, or undefined if no rules were ever set (suggestions then record `rulesVersion: 0`). */
  getActive(): Promise<ParsingRules | undefined>;
  getVersion(version: number): Promise<ParsingRules | undefined>;
  /** Newest first. */
  list(): Promise<ParsingRules[]>;
  /**
   * Store `text` as the next version and make it the only active one, atomically.
   * @throws VersionConflictError if another version was created concurrently.
   */
  createVersion(input: { text: string; createdBy: string; createdAt: string }): Promise<ParsingRules>;
}

export interface MetaRepo {
  getSyncCursor(): Promise<SyncCursor | undefined>;
  putSyncCursor(cursor: SyncCursor): Promise<void>;
  getVocab(tabKey: TabKey): Promise<VocabCache | undefined>;
  putVocab(vocab: VocabCache): Promise<void>;
  /** The "Grocery stores tracked" list cache (`grocery-stores`, issue #43). */
  getGroceryStores(): Promise<GroceryStoresCache | undefined>;
  putGroceryStores(cache: GroceryStoresCache): Promise<void>;
  /**
   * Count one AI call for New York `date`, atomically, unless `max` calls were already counted that day. Returns
   * whether the call may be made (the daily spending limit; concurrent callers can't both take the last one).
   */
  takeAiCall(date: string, max: number): Promise<boolean>;
  getAiUsage(date: string): Promise<AiUsage | undefined>;
  /**
   * Record a "Sync now" request, atomically, unless the last one is newer than `notAfter` (ISO instant): the
   * cooldown. Returns whether it was recorded (two clicks inside the cooldown can't both start a run).
   */
  takeSyncRequest(request: SyncRequest, notAfter: string): Promise<boolean>;
  getSyncRequest(): Promise<SyncRequest | undefined>;
  listMigrations(): Promise<AppliedMigration[]>;
  /** @throws AlreadyExistsError if this migration is already recorded. */
  recordMigration(migration: AppliedMigration): Promise<void>;
}

/** Raw email content (ARCHITECTURE §4 "Blob keys"). Keys are `/`-separated relative paths. */
export interface BlobPort {
  put(key: string, body: Uint8Array | string): Promise<void>;
  /** `undefined` if there is no blob under `key`. */
  get(key: string): Promise<Uint8Array | undefined>;
}

/** A held lease. Expires at `expiresAt` (epoch ms) whether or not it is released. */
export interface Lease {
  name: string;
  owner: string;
  expiresAt: number;
}

/**
 * Named, time-limited locks (DESIGN §10 per-tab lock, ARCHITECTURE §6.2 `lock#sync`). A crashed holder's lease just
 * expires.
 */
export interface LockPort {
  /** Take the lease if it is free or expired; `undefined` if someone else holds it. */
  acquire(name: string, ttlMs: number): Promise<Lease | undefined>;
  /** Extend a lease this holder still owns; `undefined` if it was lost (expired and taken). */
  renew(lease: Lease, ttlMs: number): Promise<Lease | undefined>;
  /** Release a lease this holder still owns. Returns false if it had already been lost. */
  release(lease: Lease): Promise<boolean>;
  /** Remove the lease whoever holds it (`pnpm meta:unlock`). Returns whether one existed. */
  forceRelease(name: string): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}
