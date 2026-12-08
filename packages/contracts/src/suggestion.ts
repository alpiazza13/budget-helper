import { z } from 'zod';
import { ParsedEvent } from './events.js';
import { OpStatus, Operation } from './operations.js';
import { UserEmail } from './entities.js';
import { IsoDateTime, Ulid } from './primitives.js';
import { SpendingRow, SpendingTabKey } from './rows.js';

/**
 * A row the AI fallback could only partly fill (Stage 5b, decision D2): e.g. a known sender whose format drifted
 * (description and category only; amounts never come from the AI for known senders) or a note whose amount couldn't
 * be found in the text. The suggestion then has no operations; the user completes the row in the editor (Stage 7a).
 * Also the prefilled facts of a `manual` suggestion ("Add to budget", item 5 before Stage 8): the email's date and
 * at most one amount found by code, no description. `description` became optional for that (additive: every stored
 * draft still reads; no schema-version bump).
 */
export const DraftRow = z.strictObject({
  tabKey: SpendingTabKey.optional(),
  date: SpendingRow.shape.date.optional(),
  description: SpendingRow.shape.description.optional(),
  category: SpendingRow.shape.category.optional(),
  method: SpendingRow.shape.method.optional(),
  priceCents: SpendingRow.shape.priceCents.optional(),
  period: SpendingRow.shape.period,
});
export type DraftRow = z.infer<typeof DraftRow>;

export const WarningCode = z.enum([
  'possible_duplicate',
  'needs_review',
  'new_category',
  'no_candidate_row',
  'processing_error',
  /**
   * A `groceries` row whose Period is blank or isn't in "Grocery stores tracked" (issue #43). Additive value, no
   * schema-version bump.
   */
  'grocery_store',
]);
export type WarningCode = z.infer<typeof WarningCode>;

/** Shown in the UI next to a suggestion (DESIGN §6). `message` must not contain email content. */
export const Warning = z.strictObject({
  code: WarningCode,
  message: z.string().max(500).optional(),
  /** The operation the warning is about, if it concerns just one. */
  opIndex: z.number().int().min(0).optional(),
});
export type Warning = z.infer<typeof Warning>;

/**
 * `manual`: made by a user from an email in Needs attention ("Add to budget", item 5 before Stage 8): no operations,
 * filled in the editor. Additive value, no schema-version bump (ADR-0025).
 */
export const SuggestionKind = z.enum(['purchase', 'venmo_payment', 'reimbursement', 'calcio', 'fallback', 'manual']);
export type SuggestionKind = z.infer<typeof SuggestionKind>;

/** State machine in DESIGN §10. */
export const SuggestionStatus = z.enum(['pending', 'publishing', 'published', 'publish_failed', 'rejected']);
export type SuggestionStatus = z.infer<typeof SuggestionStatus>;

/** Longest question (or hand-back reply) on an "Ask partner" flag. */
export const MAX_ASK_PARTNER_TEXT = 500;
/** The flag's label when `PARTNER_REVIEW_LABEL` is unset. */
export const DEFAULT_PARTNER_REVIEW_LABEL = 'Ask partner';
/** Longest `PARTNER_REVIEW_LABEL` (a badge and a chip). */
export const MAX_PARTNER_REVIEW_LABEL = 40;

/**
 * "Ask partner" (item 4 before Stage 8, ADR-0026): the owner doesn't know what a purchase was and asks the partner.
 * Set on a pending suggestion, cleared when the partner hands it back. Left in place when the suggestion is approved
 * or rejected (owner decision D2); only pending flagged suggestions are listed for the partner. Additive optional
 * field, no schema-version bump (owner decision D5).
 */
export const AskPartner = z.strictObject({
  at: IsoDateTime,
  by: UserEmail,
  /** User-typed; never logged. */
  question: z.string().trim().min(1).max(MAX_ASK_PARTNER_TEXT).optional(),
});
export type AskPartner = z.infer<typeof AskPartner>;

export const Suggestion = z.strictObject({
  id: Ulid,
  kind: SuggestionKind,
  status: SuggestionStatus,
  /** Optimistic-concurrency version; every edit/approve carries it. */
  version: z.number().int().min(0),
  sourceMessageIds: z.array(z.string().min(1)).min(1),
  dedupeKey: z.string().min(1).optional(),
  /** What the system proposed; never edited. May be empty (e.g. an unknown card with no tab preselected). */
  aiOperations: z.array(Operation),
  /** What will be published; editable while pending. */
  operations: z.array(Operation),
  /**
   * `fallback` and `manual` suggestions only: a partial row to complete by hand (then `operations` is empty). Never
   * edited.
   */
  draft: DraftRow.optional(),
  opStatus: z.array(OpStatus),
  warnings: z.array(Warning),
  confidence: z.number().min(0).max(1),
  rulesVersion: z.number().int().min(0),
  modelId: z.string().min(1),
  /** The deterministic parser output. Absent for `fallback` suggestions (unparsed emails). */
  parsedEvent: ParsedEvent.optional(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  publishedAt: IsoDateTime.optional(),
  /** Why the last publish stopped (`publish_failed`): a `PublishErrorCode`, possibly followed by `: <value-free detail>`. */
  publishError: z.string().optional(),
  /** Flagged for the partner ("Ask partner"); absent when not flagged. */
  askPartner: AskPartner.optional(),
  /**
   * `calcio` only: the team or event the AI read from the log (e.g. `elders`), normalized. Publishing remembers the
   * approved row under `calcio-team#<team>`, so the next log for that team gets its venue (DESIGN §9). Additive, no
   * schema bump.
   */
  calcioTeam: z.string().trim().min(1).max(100).optional(),
});

/**
 * Codes stored in `publishError` and `OpStatus.error` (DESIGN §10). `row_not_empty`: the tab's next row had content
 * when the append went to write it (someone typed into the sheet meanwhile); `row_out_of_range`: the next row is
 * more than 10 rows past the end of the tab; `sheets_error`: Google failed (HTTP status and reason follow);
 * `lease_lost`: the publish took longer than its lock and stopped writing.
 */
export const PublishErrorCode = z.enum([
  'schema_mismatch',
  'row_moved',
  'row_not_empty',
  'row_out_of_range',
  'sheets_error',
  'lease_lost',
  'internal',
]);
export type PublishErrorCode = z.infer<typeof PublishErrorCode>;
export type Suggestion = z.infer<typeof Suggestion>;
