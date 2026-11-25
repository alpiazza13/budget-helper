import { z } from 'zod';

/** Machine-readable error codes (ARCHITECTURE §5). */
export const ErrorCode = z.enum([
  'unauthorized',
  'forbidden',
  'not_found',
  'validation_failed',
  'version_conflict',
  /** The action doesn't fit the suggestion's or email's current state (e.g. approving a rejected suggestion). */
  'invalid_state',
  'schema_mismatch',
  'row_moved',
  /** Publishing stopped; the suggestion is `publish_failed` and can be retried. */
  'publish_failed',
  /** Another publish holds the tab's lock; try again in a moment. */
  'sheet_busy',
  /** "Sync now" was asked for too soon after the last run (`details.retryAfterSeconds`). */
  'rate_limited',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** The one error shape every API response uses: `{ error: { code, message, details? } }`. */
export const ApiError = z.strictObject({
  error: z.strictObject({
    code: ErrorCode,
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;
