import { z } from 'zod';

/**
 * One Gmail message, decoded: the parsers' input (docs/PARSERS.md). Produced by the Gmail adapter (Stage 4) and by
 * the committed test fixtures (ADR-0014). Header values are decoded text (no RFC 2047 encoded-words), as found in
 * the message; address headers keep their display names (`Venmo <venmo@venmo.com>`).
 */
export const DecodedMessage = z.strictObject({
  /** Gmail message ID. */
  id: z.string().min(1),
  /** When Gmail received the message, epoch milliseconds. The source of "now" for date resolution. */
  internalDate: z.number().int().nonnegative(),
  from: z.string(),
  to: z.string().optional(),
  subject: z.string(),
  /** The Date header as written by the sender (informational: dates come from `internalDate` or the body). */
  date: z.string().optional(),
  html: z.string().optional(),
  text: z.string().optional(),
});
export type DecodedMessage = z.infer<typeof DecodedMessage>;
