/**
 * Sign-in (DESIGN §13, ARCHITECTURE §6.1): `/auth/google/start` → Google → `/auth/google/callback` → session cookie.
 * The callback is a browser navigation, so its failures are HTML pages, not JSON.
 */
import { UserEmail } from '@budget-helper/contracts';
import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { LoginError, type SignInClaims } from '../auth/google-login.js';
import { pkceChallenge, randomToken, safeEqual } from '../auth/pkce.js';
import { STATE_COOKIE, STATE_TTL_SECONDS, type Tokens } from '../auth/tokens.js';
import type { AppDeps, AppEnv } from '../env.js';
import { HttpError, forbidden } from '../errors.js';
import { clearSessionCookie, setSessionCookie, stateCookieOptions } from '../middleware/session.js';
import { PAGE_CSP, notAllowedPage, signInCancelledPage, signInFailedPage, unverifiedEmailPage } from '../pages.js';
import { errorResponses, html } from '../schemas.js';

export const CALLBACK_PATH = '/api/auth/google/callback';

const startRoute = createRoute({
  method: 'get',
  path: '/api/auth/google/start',
  tags: ['auth'],
  summary: 'Start Google sign-in',
  description: 'Redirects to Google with `state`, a PKCE challenge and a `nonce`, kept in a 10-minute signed cookie.',
  responses: { 302: { description: 'Redirect to Google' } },
});

const queryParam = z.union([z.string(), z.array(z.string())]).optional();

/** The single value of a query parameter; `null` when it was repeated. */
const single = (v: string | string[] | undefined): string | undefined | null => (Array.isArray(v) ? null : v);

const callbackRoute = createRoute({
  method: 'get',
  path: CALLBACK_PATH,
  tags: ['auth'],
  summary: 'Google sign-in callback',
  description:
    'Checks `state`, exchanges the code (PKCE), verifies the ID token and checks the allowlist. ' +
    'Allowlisted: sets the 12-hour session cookie and redirects to `/`. Otherwise an HTML page.',
  request: {
    // A repeated key arrives as an array; accepted here and refused in the handler, so the browser gets the HTML page.
    query: z.object({ code: queryParam, state: queryParam, error: queryParam }),
  },
  responses: {
    302: { description: 'Signed in; redirect to `/`' },
    400: html('Sign-in failed or was cancelled'),
    403: html('The account is not allowlisted, or its email is unverified'),
    500: html('Unexpected error (e.g. storage unavailable)'),
  },
});

const logoutRoute = createRoute({
  method: 'post',
  path: '/api/auth/logout',
  tags: ['auth'],
  summary: 'Sign out',
  description: 'Clears the session cookie. Requires the CSRF header.',
  responses: { 204: { description: 'Signed out' }, 403: errorResponses[403] },
});

export function registerAuthRoutes(app: OpenAPIHono<AppEnv>, deps: AppDeps, tokens: Tokens): void {
  const redirectUri = `${deps.config.APP_BASE_URL}${CALLBACK_PATH}`;

  app.openapi(startRoute, async (c) => {
    const state = randomToken();
    const verifier = randomToken();
    const nonce = randomToken();
    setCookie(c, STATE_COOKIE, await tokens.signState({ state, verifier, nonce }), {
      ...stateCookieOptions,
      maxAge: STATE_TTL_SECONDS,
    });
    const url = deps.login.authorizationUrl({
      redirectUri,
      state,
      nonce,
      codeChallenge: await pkceChallenge(verifier),
    });
    return c.redirect(url, 302);
  });

  app.openapi(callbackRoute, async (c) => {
    const log = c.get('log');
    const query = c.req.valid('query');
    const cookie = getCookie(c, STATE_COOKIE);
    // The state cookie is single-use: cleared whatever happens next.
    deleteCookie(c, STATE_COOKIE, stateCookieOptions);
    c.header('Content-Security-Policy', PAGE_CSP);

    const fail = (reason: string) => {
      log.warn('auth.login.failed', { reason });
      return c.html(reason === 'consent_denied' ? signInCancelledPage() : signInFailedPage(), 400);
    };

    const [code, state, error] = [single(query.code), single(query.state), single(query.error)];
    if (code === null || state === null || error === null) return fail('query_invalid');
    if (error !== undefined) return fail('consent_denied');
    if (cookie === undefined) return fail('state_missing');

    try {
      const saved = await tokens.verifyState(cookie);
      if (saved === undefined) return fail('state_invalid');
      if (state === undefined || !safeEqual(state, saved.state)) return fail('state_mismatch');
      if (code === undefined) return fail('code_missing');

      let claims: SignInClaims;
      try {
        claims = await deps.login.signIn({ code, codeVerifier: saved.verifier, redirectUri, nonce: saved.nonce });
      } catch (e) {
        if (e instanceof LoginError) {
          log.warn('auth.login.failed', { reason: e.code, status: e.status });
          return c.html(signInFailedPage(), 400);
        }
        throw e;
      }

      // An unverified address may not belong to whoever signed in, so it isn't logged (or shown).
      if (!claims.emailVerified) {
        log.warn('auth.login.denied', { reason: 'email_unverified' });
        return c.html(unverifiedEmailPage(), 403);
      }
      // DESIGN §13: from here the email is verified and logged, so the owner can see who signs in or is turned away.
      const user = await deps.users.get(claims.email);
      // recordLogin is conditional: it never re-creates a user removed since the lookup.
      if (user === undefined || !(await deps.users.recordLogin(user.email, deps.clock.now().toISOString()))) {
        log.warn('auth.login.denied', { email: claims.email, reason: 'not_allowlisted' });
        return c.html(notAllowedPage(claims.email), 403);
      }
      const session = await tokens.signSession(user.email);
      log.info('auth.login.allowed', { email: user.email });
      // Last: nothing after this can throw, so a failed sign-in never carries a session cookie.
      setSessionCookie(c, session);
      return c.redirect('/', 302);
    } catch (e) {
      // A browser navigation: an HTML page rather than the JSON 500. Only the error's class name is logged.
      log.error('api.error', { error: e instanceof Error ? e.name : 'unknown' });
      return c.html(signInFailedPage(), 500);
    }
  });

  app.openapi(logoutRoute, (c) => {
    clearSessionCookie(c);
    return c.body(null, 204);
  });
}

/**
 * Test-mode sign-in (D3, Stage 6a): `POST /api/auth/test-login {email}` issues a real session for an allowlisted user,
 * so e2e tests run the production session code without Google. Registered only when `NODE_ENV=test`, and never in the
 * OpenAPI spec.
 */
export function registerTestLogin(app: OpenAPIHono<AppEnv>, deps: AppDeps, tokens: Tokens): void {
  if (deps.config.NODE_ENV !== 'test') throw new Error('test-login is only available with NODE_ENV=test');
  app.post('/api/auth/test-login', async (c: Context<AppEnv>) => {
    const body = z.object({ email: UserEmail }).safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw new HttpError(400, 'validation_failed', 'The request is invalid.');
    const user = await deps.users.get(body.data.email);
    if (user === undefined) throw forbidden('Unknown user.');
    setSessionCookie(c, await tokens.signSession(user.email));
    return c.body(null, 204);
  });
}
