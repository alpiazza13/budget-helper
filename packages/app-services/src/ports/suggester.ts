/*
 * The suggester (ARCHITECTURE §2): fills the judgment fields of a suggestion. Implemented by the deterministic
 * `FakeSuggester` (Stage 5a, `SUGGESTER=fake`) and the Bedrock one (Stage 5b). It never decides amounts, dates,
 * routing or accounts: those come from the parsers and the domain (CLAUDE.md rule 4). Implementations validate
 * their output with the contracts' zod schemas and never log prompts or completions (CLAUDE.md rule 8).
 *
 * Stage 5b adds `fallbackExtract` for unparsed emails (after redaction).
 */
import type { CalcioExtraction, PurchaseEnrichment } from '@budget-helper/contracts';
import type { CalcioExtractionRequest, PurchaseEnrichmentRequest } from '@budget-helper/domain';

export interface SuggesterPort {
  /** Recorded on every suggestion (`modelId`), e.g. `fake` or a Bedrock model ID. */
  readonly modelId: string;
  /** Description, category and period for one row on a spending tab. */
  enrichPurchase(input: PurchaseEnrichmentRequest): Promise<PurchaseEnrichment>;
  /** Date (resolved in New York against `sentAt`), duration, team, notes and a venue guess from a calcio log. */
  extractCalcio(input: CalcioExtractionRequest): Promise<CalcioExtraction>;
}
