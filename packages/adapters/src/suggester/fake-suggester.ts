/**
 * `SUGGESTER=fake` (ARCHITECTURE §1, LOCAL_DEV "Safety defaults"): deterministic placeholders for the judgment
 * fields, for offline dev and tests. No network, no cost. Amounts, dates, tabs and methods are never the
 * suggester's anyway, so suggestions made with it have real facts and placeholder words.
 */
import type { SuggesterPort } from '@budget-helper/app-services';
import { CalcioExtraction, PurchaseEnrichment } from '@budget-helper/contracts';
import type { CalcioExtractionRequest, PurchaseEnrichmentRequest } from '@budget-helper/domain';

export const FAKE_MODEL_ID = 'fake';
export const FAKE_CATEGORY = 'Uncategorized';
const MAX_TEXT = 500;

/** Collapse whitespace and cap at the cell limit. */
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT).trim();

export class FakeSuggester implements SuggesterPort {
  readonly modelId = FAKE_MODEL_ID;

  /** Description = the merchant text or the Venmo note (or `Venmo`); category `Uncategorized`; no period. */
  enrichPurchase(input: PurchaseEnrichmentRequest): Promise<PurchaseEnrichment> {
    const raw = input.source === 'card' ? input.merchantRaw : input.note;
    const description = tidy(raw) || 'Venmo';
    return Promise.resolve(PurchaseEnrichment.parse({ description, category: FAKE_CATEGORY, confidence: 0.5 }));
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
}
