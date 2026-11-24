import { z } from 'zod';
import { ParsedEvent } from './events.js';
import { OpStatus, Operation } from './operations.js';
import { IsoDateTime, Ulid } from './primitives.js';
import { SpendingRow, SpendingTabKey } from './rows.js';

/**
 * A row the AI fallback could only partly fill (Stage 5b, decision D2): e.g. a known sender whose format drifted
 * (description and category only; amounts never come from the AI for known senders) or a note whose amount couldn't
 * be found in the text. The suggestion then has no operations; the user completes the row in the editor (Stage 7a).
 */
export const DraftRow = z.strictObject({
  tabKey: SpendingTabKey.optional(),
  date: SpendingRow.shape.date.optional(),
  description: SpendingRow.shape.description,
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

export const SuggestionKind = z.enum(['purchase', 'venmo_payment', 'reimbursement', 'calcio', 'fallback']);
export type SuggestionKind = z.infer<typeof SuggestionKind>;

/** State machine in DESIGN §10. */
export const SuggestionStatus = z.enum(['pending', 'publishing', 'published', 'publish_failed', 'rejected']);
export type SuggestionStatus = z.infer<typeof SuggestionStatus>;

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
  /** `fallback` suggestions only: a partial row to complete by hand (then `operations` is empty). Never edited. */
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
  publishError: z.string().optional(),
});
export type Suggestion = z.infer<typeof Suggestion>;
