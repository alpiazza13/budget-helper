import { z } from 'zod';
import { AiIssue, NoSuggestion } from './ai-health.js';
import { IsoDateTime, LocalDate, Ulid } from './primitives.js';
import { CalcioRow, SpendingRow, SpendingTabKey, TabKey } from './rows.js';

/*
 * Records the app stores in DynamoDB (ARCHITECTURE §4) and that the API may show. `Suggestion` lives in
 * suggestion.ts. The repositories add `schemaVersion` (and table keys) on write and strip them on read, so these
 * schemas describe the record itself.
 */

/** Lowercased email address: the Users key, and the identity in audit records. */
export const UserEmail = z.email().transform((s) => s.toLowerCase());
export type UserEmail = z.infer<typeof UserEmail>;

/**
 * `site_name` grants no API action: it only lets the user see the private site name (`APP_NAME`, issue #46) after
 * signing in, so a user added later sees `PUBLIC_APP_NAME` unless the owner grants it.
 */
export const Permission = z.enum(['read', 'write', 'admin', 'site_name']);
export type Permission = z.infer<typeof Permission>;

/** The site's name before sign-in, on the sign-in pages, and for users without `site_name` (issue #46). */
export const PUBLIC_APP_NAME = 'Budget Helper';
/** Longest `APP_NAME` (the header and the browser tab title). */
export const MAX_APP_NAME = 40;

/** An allowlisted user (DESIGN §13). */
export const User = z.strictObject({
  email: UserEmail,
  /** Non-empty, no duplicates. */
  permissions: z
    .array(Permission)
    .min(1)
    .refine((p) => new Set(p).size === p.length, 'must not repeat a permission'),
  createdAt: IsoDateTime,
  /** Who added the user: an email, or `cli` for the users CLI. */
  addedBy: z.string().min(1),
  lastLoginAt: IsoDateTime.optional(),
});
export type User = z.infer<typeof User>;

/**
 * `unreadable`: a placeholder for a message sync gave up on (it couldn't be fetched or stored in MAX_MESSAGE_RUNS runs
 * over a day; ARCHITECTURE §6.2). It holds no content, only the message ID and `gaveUp`, so Needs attention can show it
 * (item 3 before Stage 8).
 */
export const EmailDisposition = z.enum(['suggested', 'ignored', 'unparsed', 'unreadable']);
export type EmailDisposition = z.infer<typeof EmailDisposition>;

/** Dispositions that wait in Needs attention until dismissed (`suggested` emails are resolved through suggestions). */
export const WAITING_DISPOSITIONS = [
  'unparsed',
  'ignored',
  'unreadable',
] as const satisfies readonly EmailDisposition[];
export type WaitingDisposition = (typeof WAITING_DISPOSITIONS)[number];

export function isWaitingDisposition(d: EmailDisposition): d is WaitingDisposition {
  return (WAITING_DISPOSITIONS as readonly EmailDisposition[]).includes(d);
}

/** The step a given-up message last failed at: fetching it, a storage read while processing it, or storing it. */
export const GaveUpStep = z.enum(['fetch', 'process', 'store']);
export type GaveUpStep = z.infer<typeof GaveUpStep>;

/** Why and when sync gave up on a message (`unreadable` placeholders only). Codes only, never content. */
export const EmailGaveUp = z.strictObject({
  at: IsoDateTime,
  firstFailedAt: IsoDateTime,
  runs: z.number().int().min(1),
  step: GaveUpStep,
  /** Value-free, e.g. `GoogleApiError HTTP 500` or `TimeoutError`. */
  code: z.string().min(1).max(200),
});
export type EmailGaveUp = z.infer<typeof EmailGaveUp>;

/**
 * What resolving an email does in Gmail (`GMAIL_RESOLVE_ACTION`, DESIGN §11, ADR-0023): `none` makes no request (local
 * dev, live tests), `label` adds the `processed` label and marks it read, `trash` moves it to Trash.
 */
export const ResolveAction = z.enum(['none', 'label', 'trash']);
export type ResolveAction = z.infer<typeof ResolveAction>;

/** The action that actually ran on an email: `none` never does anything, so it is never stored. */
export const AppliedResolveAction = z.enum(['label', 'trash']);
export type AppliedResolveAction = z.infer<typeof AppliedResolveAction>;

/**
 * When an email was resolved in Gmail and how. Present means "done": it is never acted on again, whatever
 * `GMAIL_RESOLVE_ACTION` says later (owner decision B: a `label`ed email is never trashed after a switch to `trash`).
 */
export const EmailResolution = z.strictObject({ at: IsoDateTime, action: AppliedResolveAction });
export type EmailResolution = z.infer<typeof EmailResolution>;

/** One ingested Gmail message (DESIGN §5). The raw content is in the blob store under `blobKey*`. */
export const SourceEmail = z.strictObject({
  messageId: z.string().min(1),
  /** Absent only on an `unreadable` placeholder (the message was never fetched). */
  threadId: z.string().min(1).optional(),
  from: z.string(),
  to: z.string().optional(),
  subject: z.string(),
  /** When Gmail received the message, epoch milliseconds. */
  internalDate: z.number().int().nonnegative(),
  historyId: z.string().min(1).optional(),
  blobKeyHtml: z.string().min(1).optional(),
  blobKeyText: z.string().min(1).optional(),
  blobKeyHeaders: z.string().min(1).optional(),
  /** The parser that handled it; absent when no parser matched. */
  parserId: z.string().min(1).optional(),
  disposition: EmailDisposition,
  suggestionIds: z.array(Ulid),
  /** Optimistic-concurrency version: sync, dismiss and resolving may all update one email. Starts at 0. */
  version: z.number().int().min(0),
  /**
   * Set once the email was labeled or trashed in Gmail (schema version 2; version 1 had `trashedAt`, rewritten to
   * `{ at, action: 'trash' }` by migration 0001). Absent: nothing was done in Gmail yet (or only under `none`).
   */
  resolved: EmailResolution.optional(),
  dismissedAt: IsoDateTime.optional(),
  /**
   * Who dismissed it (Stage 6b). The audit record for a dismissal: an email without a suggestion has no Interaction.
   * Additive optional field, no schema-version bump (ADR-0015).
   */
  dismissedBy: UserEmail.optional(),
  /**
   * Set only on an `unreadable` placeholder (item 3 before Stage 8). Additive optional field like `dismissedBy`, as
   * are the `unreadable` disposition and the optional `threadId`: no schema-version bump (ADR-0024).
   */
  gaveUp: EmailGaveUp.optional(),
  /**
   * Why an `unparsed` email has no suggestion, set by sync (item 7 before Stage 8): e.g. the AI call failed with
   * `http_401`. A reason code and an error code only. Additive optional field, no schema-version bump (owner
   * decision D2, ADR-0015).
   */
  noSuggestion: NoSuggestion.optional(),
  ingestedAt: IsoDateTime,
});
export type SourceEmail = z.infer<typeof SourceEmail>;

/**
 * `create`: a user made the suggestion from an email ("Add to budget", item 5 before Stage 8). Additive value, no
 * schema-version bump (ADR-0025). `ask_partner` / `answer_partner`: a suggestion flagged for the partner and handed
 * back ("Ask partner", item 4); the question or reply is the `note`. Additive values, no bump (ADR-0026).
 */
export const InteractionAction = z.enum([
  'edit',
  'approve',
  'reject',
  'retry',
  'dismiss',
  'create',
  'ask_partner',
  'answer_partner',
]);
export type InteractionAction = z.infer<typeof InteractionAction>;

/** Audit record of one user action on a suggestion (DESIGN §5, F8). `before`/`after` are suggestion snapshots. */
export const Interaction = z.strictObject({
  suggestionId: Ulid,
  /** Unique id; together with `at` it orders interactions of the same suggestion. */
  id: Ulid,
  at: IsoDateTime,
  action: InteractionAction,
  userEmail: UserEmail,
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  note: z.string().max(2000).optional(),
});
export type Interaction = z.infer<typeof Interaction>;

/** `merchant#<normalized>` (normalizeMerchant) or `calcio-team#<team>`. */
export const MemoryKey = z.string().regex(/^(merchant|calcio-team)#.+$/, 'must be merchant#… or calcio-team#…');
export type MemoryKey = z.infer<typeof MemoryKey>;

/** Final approved values for a merchant or calcio team (DESIGN §12 "Learning"). */
const memoryBase = { key: MemoryKey, at: IsoDateTime, suggestionId: Ulid };

/** The row must match the tab, as in `AppendOperation`: spending rows on spending tabs, calcio rows on `calcio`. */
export const MemoryEntry = z.discriminatedUnion('tabKey', [
  z.strictObject({ ...memoryBase, tabKey: SpendingTabKey, row: SpendingRow }),
  z.strictObject({ ...memoryBase, tabKey: z.literal('calcio'), row: CalcioRow }),
]);
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const MAX_RULES_BYTES = 200_000;

/** UTF-8 byte length, computed without TextEncoder (contracts has no DOM or Node types). */
export function utf8Length(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** One version of the owner's plain-English parsing rules (F11). Version 0 means "no rules yet". */
export const ParsingRules = z.strictObject({
  ruleset: z.literal('default'),
  version: z.number().int().min(1),
  /** Capped in UTF-8 bytes, well under DynamoDB's 400 KB item limit. */
  text: z.string().refine((s) => utf8Length(s) <= MAX_RULES_BYTES, `must be at most ${MAX_RULES_BYTES} bytes`),
  createdBy: z.string().min(1),
  createdAt: IsoDateTime,
  active: z.boolean(),
});
export type ParsingRules = z.infer<typeof ParsingRules>;

/** Gmail sync state (`Meta` item `sync#gmail`). */
export const SyncCursor = z.strictObject({
  historyId: z.string().min(1).optional(),
  /**
   * Where mail processing starts (`pnpm sync:init`): "now" for `--from-now`, or the start of a day for `--since`.
   * Without a `historyId`, sync lists mail received since this instant (Trash excluded). With one, it is the floor
   * for the expired-history fallback until a run has succeeded.
   */
  startFrom: IsoDateTime.optional(),
  lastRunAt: IsoDateTime.optional(),
  lastSuccessAt: IsoDateTime.optional(),
  /** Short error code/message from the last failed run. Never email content. */
  lastError: z.string().max(500).optional(),
  /**
   * Messages that couldn't be fetched or stored, holding the cursor back: how many runs they've failed and since
   * when. After enough runs AND enough time sync gives up on one (logs it once, names it in `lastError`), so a poison
   * message can't freeze the cursor, while a short outage only delays mail.
   */
  failing: z
    .array(
      z.strictObject({
        messageId: z.string().min(1),
        runs: z.number().int().min(1),
        firstFailedAt: IsoDateTime,
        /** Set once sync has given up on it (it no longer holds the cursor). */
        gaveUp: z.literal(true).optional(),
      }),
    )
    .max(500)
    .optional(),
  /**
   * Set when a run allowed past the flood breaker (`pnpm sync --allow-flood`) couldn't advance the cursor: later runs
   * keep processing that same backlog instead of tripping again, until the cursor advances (then it is dropped).
   */
  floodAllowed: z.literal(true).optional(),
  /**
   * The last run's AI problem (failures or a limit reached), shown by the Sync chip (item 7 before Stage 8). Codes
   * and counts only. Additive optional field, no schema-version bump (owner decision D2, ADR-0015).
   */
  lastAiIssue: AiIssue.optional(),
});
export type SyncCursor = z.infer<typeof SyncCursor>;

/**
 * The last "Sync now" request (`Meta` item `sync-request`), written with a conditional update so two clicks can't
 * both start a run inside the cooldown (Stage 6b).
 */
export const SyncRequest = z.strictObject({
  requestedAt: IsoDateTime,
  runId: Ulid,
});
export type SyncRequest = z.infer<typeof SyncRequest>;

/** Where a tab's Category list came from: the column's Table dropdown, or the distinct values of its recent rows. */
export const CategorySource = z.enum(['dropdown', 'recent_rows']);
export type CategorySource = z.infer<typeof CategorySource>;

/**
 * A tab's Category and Method lists, cached per tab (`Meta` item `vocab#<tab>`, 6 h). `methods` is present only when
 * it came from the Method column's dropdown; otherwise the list is built from `CARD_ROUTES` + `Venmo` when read, so a
 * config change shows at once.
 */
export const VocabCache = z.strictObject({
  tabKey: TabKey,
  categories: z.array(z.string()),
  categorySource: CategorySource,
  methods: z.array(z.string()).optional(),
  /**
   * `vocab#calcio` only (Stage 5c): the Location list, the past year's venues most recently used first. That item's
   * `categories` is empty. Additive, no schema bump.
   */
  locations: z.array(z.string()).optional(),
  /** Spending tabs only (issue #74): Period values from rows dated in the past year, cached independently for 6 h. */
  periods: z.array(z.string()).optional(),
  periodsFetchedAt: IsoDateTime.optional(),
  fetchedAt: IsoDateTime,
});
export type VocabCache = z.infer<typeof VocabCache>;

/**
 * The "Grocery stores tracked" tab's store names (issue #43), cached in `Meta` item `grocery-stores` for 15 min: the
 * Period options of a `groceries` row, in the sheet's order.
 */
export const GroceryStoresCache = z.strictObject({
  stores: z.array(z.string()),
  fetchedAt: IsoDateTime,
});
export type GroceryStoresCache = z.infer<typeof GroceryStoresCache>;

/** AI calls made on one New York day (`Meta` item `ai-usage#<date>`): the daily spending limit (DESIGN §12). */
export const AiUsage = z.strictObject({
  date: LocalDate,
  calls: z.number().int().min(0),
});
export type AiUsage = z.infer<typeof AiUsage>;

/**
 * A migration id: `NNNN-kebab-name`, the migration's file name without `.ts` (`0001-suggestion-source`). Words are
 * lowercase letters/digits separated by single hyphens. The one rule for both file names (scripts/lib/migrations.ts)
 * and stored records, so they can't disagree. Part of the frozen record below: never make it stricter.
 */
export const MigrationId = z.string().regex(/^\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be NNNN-kebab-name');
export type MigrationId = z.infer<typeof MigrationId>;

/**
 * A data migration recorded as applied (`Meta` item `migration#<id>`).
 * FROZEN (ADR-0015): `pnpm migrate` must read these records before any migration can run, so neither this shape nor
 * the primitives it uses (`IsoDateTime`) may change in a way that rejects records already stored. If a primitive must
 * change, give `appliedAt` its own inline schema first.
 */
export const AppliedMigration = z.strictObject({
  id: MigrationId,
  appliedAt: IsoDateTime,
});
export type AppliedMigration = z.infer<typeof AppliedMigration>;
