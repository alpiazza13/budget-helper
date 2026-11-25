import type { Logger } from '@budget-helper/app-services';
import { newId } from '@budget-helper/adapters';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.js';
import { withFields } from '../logger.js';

/**
 * Gives each request an ID (returned as `X-Request-Id`, on every log line) and logs one line per request: method,
 * path (never the query string, which holds the sign-in code and state), status and duration.
 */
export function requestContext(logger: Logger, now: () => number = Date.now) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const requestId = newId();
    const log = withFields(logger, { requestId });
    c.set('requestId', requestId);
    c.set('log', log);
    const started = now();
    await next();
    c.header('X-Request-Id', requestId);
    // Nothing the API returns may be cached by the browser or a proxy (budget data, sessions).
    c.header('Cache-Control', 'no-store');
    log.info('api.request', { method: c.req.method, path: c.req.path, status: c.res.status, ms: now() - started });
  });
}
