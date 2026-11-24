/**
 * `SUGGESTER=off` / `SUGGESTER=fake` (ARCHITECTURE §1, LOCAL_DEV "Safety defaults"): deterministic placeholders for
 * the judgment fields, with no AI at all: `off` is AI-off production (e.g. before Bedrock access is granted), `fake`
 * is for offline dev and tests. No network, no cost. Amounts, dates, tabs and methods are never the
 * suggester's anyway, so suggestions made with it have real facts and placeholder words. The fallback always answers
 * "not budget-related", so unparsed emails wait in "Needs attention" as without the AI.
 */
import type { SuggesterPort } from '@budget-helper/app-services';
import { CalcioExtraction, FallbackExtraction, PurchaseEnrichment } from '@budget-helper/contracts';
import {
  PLACEHOLDER_CATEGORY,
  placeholderEnrichment,
  type CalcioExtractionRequest,
  type PurchaseEnrichmentRequest,
} from '@budget-helper/domain';

export const FAKE_MODEL_ID = 'fake';
export const FAKE_CATEGORY = PLACEHOLDER_CATEGORY;
const MAX_TEXT = 500;

/** Collapse whitespace and cap at the cell limit. */
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT).trim();

export class FakeSuggester implements SuggesterPort {
  /**
   * @param modelId recorded on every suggestion: `fake` (dev/tests) or `off` (`SUGGESTER=off`: production without AI),
   *   so suggestions made without AI can be told apart later.
   */
  constructor(readonly modelId: 'fake' | 'off' = FAKE_MODEL_ID) {}
  /** No AI, no cost: sync skips the AI limits and the prompt's Sheets reads. */
  readonly usesAi = false;

  /** Description = the merchant text or the Venmo note (or `Venmo`); category `Uncategorized`; no period. */
  enrichPurchase(input: PurchaseEnrichmentRequest): Promise<PurchaseEnrichment> {
    return Promise.resolve(PurchaseEnrichment.parse({ ...placeholderEnrichment(input), confidence: 0.5 }));
  }

  /** Date = the New York send date, duration 0, no team or venue, notes = the text. */
  extractCalcio(input: CalcioExtractionRequest): Promise<CalcioExtraction> {
    return Promise.resolve(
      CalcioExtraction.parse({
        date: input.sentDate,
        durationMinutes: 0,
        teamOrEvent: '',
        notes: tidy(input.text),
        confidence: 0,
      }),
    );
  }

  /** Never budget-related: no suggestion, as before Stage 5b. */
  fallbackExtract(): Promise<FallbackExtraction> {
    return Promise.resolve(FallbackExtraction.parse({ relevant: false, confidence: 0 }));
  }
}
