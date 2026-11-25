import type { Hook } from '@hono/zod-openapi';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../env.js';
import { HttpError, errorBody } from '../errors.js';
import type { ErrorCode } from '@budget-helper/contracts';
import { ServiceError, type ServiceErrorCode } from '@budget-helper/app-services';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** HTTP status for each refusal the services give (messages and details are value-free by construction). */
const SERVICE_STATUS: Record<ServiceErrorCode, ContentfulStatusCode> = {
  not_found: 404,
  version_conflict: 409,
  invalid_state: 409,
  sheet_busy: 409,
  validation_failed: 400,
  rate_limited: 429,
};

/** Codes for Hono's own `HTTPException`s; any other client error is `validation_failed`. */
const HTTP_EXCEPTION_CODES: Partial<Record<number, ErrorCode>> = {
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
};

/**
 * Maps every error to `{ error: { code, message, details? } }`. Unexpected errors become a 500 `internal`; only the
 * error's class name is logged, since messages from libraries can contain input.
 */
export const onError: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof HttpError) return c.json(errorBody(err.code, err.message, err.details), err.status);
  if (err instanceof ServiceError) {
    const seconds = err.details?.retryAfterSeconds;
    if (err.code === 'rate_limited' && typeof seconds === 'number') c.header('Retry-After', String(seconds));
    return c.json(errorBody(err.code, err.message, err.details), SERVICE_STATUS[err.code]);
  }
  if (err instanceof HTTPException && err.status < 500) {
    // Hono's own client errors, e.g. a malformed JSON body.
    const code = HTTP_EXCEPTION_CODES[err.status] ?? 'validation_failed';
    return c.json(errorBody(code, 'The request was refused.'), err.status);
  }
  logOf(c)?.error('api.error', { error: err.name });
  return c.json(errorBody('internal', 'Something went wrong.'), 500);
};

export const notFound: NotFoundHandler<AppEnv> = (c) => c.json(errorBody('not_found', 'No such endpoint.'), 404);

/**
 * Request validation failures (zod) → 400 `validation_failed`. `details` lists the failing paths and zod issue codes,
 * never the values that failed.
 */
export const validationHook: Hook<unknown, AppEnv, string, unknown> = (result, c) => {
  if (result.success) return;
  const issues = result.error.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code }));
  return c.json(errorBody('validation_failed', 'The request is invalid.', { target: result.target, issues }), 400);
};

function logOf(c: Context<AppEnv>) {
  try {
    return c.get('log');
  } catch {
    return undefined;
  }
}
