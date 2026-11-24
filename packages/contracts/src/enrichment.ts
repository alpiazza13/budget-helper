import { z } from 'zod';
import { LocalDate } from './primitives.js';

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

/** Fields of a calcio log (DESIGN §9). The venue normally comes from memory (Stage 5c); `venueGuess` is the AI's. */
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
  notes: text,
  venueGuess: text.min(1).optional(),
  confidence: z.number().min(0).max(1),
});
export type CalcioExtraction = z.infer<typeof CalcioExtraction>;
