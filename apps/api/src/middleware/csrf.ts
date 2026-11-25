import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.js';
import { forbidden } from '../errors.js';

export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'budget-helper';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF (DESIGN §13): SameSite=Lax cookies plus a required `X-Requested-With: budget-helper` header on every request
 * that isn't GET/HEAD/OPTIONS. A cross-site form can't set a custom header, and a cross-site `fetch` that sets one
 * needs a CORS preflight, which this API never grants.
 */
export const csrf = createMiddleware<AppEnv>(async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method) && c.req.header(CSRF_HEADER) !== CSRF_VALUE) {
    throw forbidden(`Missing or wrong ${CSRF_HEADER} header.`);
  }
  await next();
});
