/*
 * The suggester (ARCHITECTURE §2): fills the judgment fields of a suggestion. Implemented by the deterministic
 * `FakeSuggester` (`SUGGESTER=fake`) and `ClaudeSuggester` (Stage 5b). It never decides amounts, dates, routing or
 * accounts of emails a parser handles: those come from the parsers and the domain (CLAUDE.md rule 4). For unparsed
 * emails, `fallbackExtract` proposes a whole row, but its amount is a quote that the domain checks against the email
 * text (`fallbackDraft`). Implementations validate their output with the contracts' zod schemas, retry once, and
 * never log prompts or completions (CLAUDE.md rule 8). A method that still fails throws: the sync service then falls
 * back to placeholder fields with `needs_review` (enrichment) or leaves the email in "Needs attention" (fallback).
 */
import {
  AiErrorCode,
  type CalcioExtraction,
  type FallbackExtraction,
  type MemoryEntry,
  type PurchaseEnrichment,
  type SheetSpendingRow,
  type SpendingTabKey,
} from '@budget-helper/contracts';
import type { CalcioExtractionRequest, FallbackRequest, PurchaseEnrichmentRequest } from '@budget-helper/domain';

/**
 * A value-free suggester failure (the `GoogleApiError` pattern): `code` such as `http_401`, `http_429`, `timeout`,
 * `invalid_output`, never the provider's message. Adapters throw subclasses (`ClaudeSuggesterError`), so the sync
 * service can record the code (`SyncCursor.lastAiIssue`, `SourceEmail.noSuggestion`) without importing an adapter.
 */
export class SuggesterError extends Error {
  override readonly name: string = 'SuggesterError';
  /** The given code if it is a bare code (`AiErrorCode`), else `unexpected`: the message and the stored code agree. */
  readonly code: string;
  constructor(
    code: string,
    readonly retryable: boolean,
  ) {
    const safe = AiErrorCode.safeParse(code).success ? code : 'unexpected';
    super(`ai call failed: ${safe}`);
    this.code = safe;
  }
}

/** What the AI gets besides the request itself (DESIGN §12 "Prompt contents"). Gathered by the sync service. */
export interface SuggestionContext {
  /** The active parsing rules (owner-authored); absent when none were set. */
  rulesText?: string;
  /** Per tab: distinct Category values of recent rows, most used first. Absent when it couldn't be read. */
  vocab: Partial<Record<SpendingTabKey, readonly string[]>>;
  /** Per tab: the most recent rows, oldest first, as style examples. */
  recentRows: Partial<Record<SpendingTabKey, readonly SheetSpendingRow[]>>;
  /** Per tab: the Method labels in use (CARD_ROUTES methods and `Venmo`). */
  methods: Partial<Record<SpendingTabKey, readonly string[]>>;
  /** Final rows of earlier approvals for the same merchant, newest first. */
  memory: readonly MemoryEntry[];
}

/** What the AI gets besides a calcio log (DESIGN §9): the rules, and the venues already used in the tab. */
export interface CalcioContext {
  rulesText?: string;
  /** The past year's Locations, most recently used first (`recentLocations`), so a guess names a real venue. */
  venues: readonly string[];
}

export interface SuggesterPort {
  /** Recorded on every suggestion (`modelId`), e.g. `fake` or a Claude model ID. */
  readonly modelId: string;
  /**
   * Whether calls reach an AI model (and cost money). `false` for the placeholder suggesters (`SUGGESTER=off`/`fake`):
   * sync then skips the AI call limits, the daily usage counter and the Sheets reads that only feed the prompt.
   */
  readonly usesAi: boolean;
  /** Description, category and period for one row on a spending tab. */
  enrichPurchase(input: PurchaseEnrichmentRequest, context: SuggestionContext): Promise<PurchaseEnrichment>;
  /**
   * Date (resolved in New York against `sentAt`), duration, team, the lead-in to cut and a venue guess from a
   * (redacted) calcio log. Code checks the answer and makes the notes (`buildDraft`).
   */
  extractCalcio(input: CalcioExtractionRequest, context: CalcioContext): Promise<CalcioExtraction>;
  /** Whether a redacted unparsed email is budget-related, and the row it suggests (ADR-0018). */
  fallbackExtract(input: FallbackRequest, context: SuggestionContext): Promise<FallbackExtraction>;
}
