import type { UsersRepo } from '@budget-helper/app-services';
import type { Permission } from '@budget-helper/contracts';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, type Tokens } from '../auth/tokens.js';
import type { AppEnv } from '../env.js';
import { forbidden, unauthorized } from '../errors.js';

/** `__Host-` cookies must be Secure, Path=/ and have no Domain. Browsers accept Secure cookies on http://localhost. */
const COOKIE_BASE = { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' } as const;

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { ...COOKIE_BASE, maxAge: SESSION_TTL_SECONDS });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, COOKIE_BASE);
}

export const stateCookieOptions = COOKIE_BASE;

/**
 * Requires a valid session whose user is still allowlisted and holds `perm`, and sets `c.var.user`. The user is
 * re-read on every request, so removing someone or changing their permissions takes effect at once (ADR-0008).
 * Permissions don't imply each other: `write` alone doesn't grant `read`.
 *
 * No session, an invalid or expired one, or a removed user → 401 (and the cookie is cleared); missing `perm` → 403.
 */
export function makeRequirePerm(tokens: Tokens, users: UsersRepo) {
  return (perm: Permission) =>
    createMiddleware<AppEnv>(async (c, next) => {
      const token = getCookie(c, SESSION_COOKIE);
      if (token === undefined) throw unauthorized();
      const email = await tokens.verifySession(token);
      const user = email === undefined ? undefined : await users.get(email);
      if (user === undefined) {
        clearSessionCookie(c);
        throw unauthorized();
      }
      if (!user.permissions.includes(perm)) throw forbidden();
      c.set('user', user);
      await next();
    });
}

export type RequirePerm = ReturnType<typeof makeRequirePerm>;
