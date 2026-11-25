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
import { forbidden } from '../errors.js';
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

const callbackRoute = createRoute({
  method: 'get',
  path: CALLBACK_PATH,
  tags: ['auth'],
  summary: 'Google sign-in callback',
  description:
    'Checks `state`, exchanges the code (PKCE), verifies the ID token and checks the allowlist. ' +
    'Allowlisted: sets the 12-hour session cookie and redirects to `/`. Otherwise an HTML page.',
  request: {
    query: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }),
  },
  responses: {
    302: { description: 'Signed in; redirect to `/`' },
    400: html('Sign-in failed or was cancelled'),
    403: html('The account is not allowlisted, or its email is unverified'),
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

    const fail = (reason: string, status: 400 = 400) => {
      log.warn('auth.login.failed', { reason });
      return c.html(reason === 'consent_denied' ? signInCancelledPage() : signInFailedPage(), status);
    };

    if (query.error !== undefined) return fail('consent_denied');
    if (cookie === undefined) return fail('state_missing');
    const saved = await tokens.verifyState(cookie);
    if (saved === undefined) return fail('state_invalid');
    if (query.state === undefined || !safeEqual(query.state, saved.state)) return fail('state_mismatch');
    if (query.code === undefined) return fail('code_missing');

    let claims: SignInClaims;
    try {
      claims = await deps.login.signIn({
        code: query.code,
        codeVerifier: saved.verifier,
        redirectUri,
        nonce: saved.nonce,
      });
    } catch (e) {
      if (e instanceof LoginError) {
        log.warn('auth.login.failed', { reason: e.code, status: e.status });
        return c.html(signInFailedPage(), 400);
      }
      throw e;
    }

    // DESIGN §13: sign-in events log the (verified) email, so the owner can see who signs in or is turned away.
    if (!claims.emailVerified) {
      log.warn('auth.login.denied', { email: claims.email, reason: 'email_unverified' });
      return c.html(unverifiedEmailPage(), 403);
    }
    const user = await deps.users.get(claims.email);
    // recordLogin is conditional: it never re-creates a user removed since the lookup.
    if (user === undefined || !(await deps.users.recordLogin(user.email, deps.clock.now().toISOString()))) {
      log.warn('auth.login.denied', { email: claims.email, reason: 'not_allowlisted' });
      return c.html(notAllowedPage(claims.email), 403);
    }
    setSessionCookie(c, await tokens.signSession(user.email));
    log.info('auth.login.allowed', { email: user.email });
    return c.redirect('/', 302);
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
    if (!body.success) throw forbidden('Unknown user.');
    const user = await deps.users.get(body.data.email);
    if (user === undefined) throw forbidden('Unknown user.');
    setSessionCookie(c, await tokens.signSession(user.email));
    return c.body(null, 204);
  });
}
