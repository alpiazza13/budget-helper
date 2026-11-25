import type { ApiError, ErrorCode } from '@budget-helper/contracts';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** An error the API answers with `{ error: { code, message, details? } }`. Messages are fixed text, never input. */
export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function errorBody(code: ErrorCode, message: string, details?: unknown): ApiError {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

export const unauthorized = () => new HttpError(401, 'unauthorized', 'Sign in required.');
export const forbidden = (message = 'You do not have permission for this.') => new HttpError(403, 'forbidden', message);
