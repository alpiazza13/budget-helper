import { z } from 'zod';

/** Machine-readable error codes (ARCHITECTURE §5). */
export const ErrorCode = z.enum([
  'unauthorized',
  'forbidden',
  'not_found',
  'validation_failed',
  'version_conflict',
  'schema_mismatch',
  'row_moved',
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
