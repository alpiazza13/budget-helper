import { z } from 'zod';
import { LocalDate } from './primitives.js';
import { SpendingTabKey } from './rows.js';

/*
 * What the suggester (AI, or the fake one) returns: judgment fields only, never amounts, routing or accounts
 * (CLAUDE.md rule 4, DESIGN §12). Every response is validated with these schemas at the boundary.
 */

const MAX_TEXT = 500;
const text = z.string().trim().max(MAX_TEXT);

/** Description, category and period for a purchase or Venmo payment row. */
export const PurchaseEnrichment = z.strictObject({
  description: text.min(1),
  category: text.min(1),
  /** Blank → no period. */
  period: text.optional(),
  confidence: z.number().min(0).max(1),
});
export type PurchaseEnrichment = z.infer<typeof PurchaseEnrichment>;

/**
 * Fields of a calcio log (DESIGN §9). The venue normally comes from memory (`calcioVenue`); `venueGuess` is the AI's.
 * The AI never writes the notes: it quotes the lead-in (`leadIn`) and code cuts it off the owner's own text
 * (`calcioNotes`, owner decision D1, Stage 5c), so the notes are always the owner's words.
 */
export const CalcioExtraction = z.strictObject({
  /** Resolved against the send time in New York ("yesterday" → the day before the New York send date). */
  date: LocalDate,
  durationMinutes: z
    .number()
    .int()
    .min(0)
    .max(24 * 60),
  /** e.g. "elders", "rangers"; '' when none is named. */
  teamOrEvent: text,
  /** The leading date and duration words exactly as written, e.g. `Yesterday 11/10, 45 minutes,`; '' when none. */
  leadIn: text,
  venueGuess: text.min(1).optional(),
  /** Only when the parsing rules say what a calcio period is; blank otherwise. */
  period: text.optional(),
  confidence: z.number().min(0).max(1),
});
export type CalcioExtraction = z.infer<typeof CalcioExtraction>;

const confidence = z.number().min(0).max(1);

/**
 * The AI fallback for an `unparsed` email (DESIGN §12, ADR-0018): is it budget-related, and if so, the row it
 * suggests. The AI never states an amount: `amountText` is the amount **quoted** from the (redacted) email text,
 * e.g. `"15"` or `"$1,234.50"`; code checks the quote is really there and parses it (`fallbackDraft`). For a known
 * sender (the email has a `parserId`), every fact field is ignored: only description, category and period are used.
 */
export const FallbackExtraction = z.discriminatedUnion('relevant', [
  z.strictObject({ relevant: z.literal(false), confidence }),
  z.strictObject({
    relevant: z.literal(true),
    /** Whose spending it is; absent when the email doesn't say. */
    tabKey: SpendingTabKey.optional(),
    description: text.min(1),
    category: text.min(1),
    period: text.optional(),
    method: text.min(1).optional(),
    /** Resolved against the send date in New York ("today" → the New York send date). */
    date: LocalDate.optional(),
    amountText: z.string().trim().min(1).max(40).optional(),
    confidence,
  }),
]);
export type FallbackExtraction = z.infer<typeof FallbackExtraction>;
