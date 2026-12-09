import type { Permission } from '@budget-helper/contracts';
import { HTTPException } from 'hono/http-exception';
import { describe, expect, it } from 'vitest';
import { SESSION_COOKIE, Tokens } from './auth/tokens.js';
import { makeRequirePerm } from './middleware/session.js';
import { TEST_SECRET, csrfHeaders, makeTestApp, setCookieHeader, type TestApp } from './test-helpers.js';

const HOUR = 60 * 60 * 1000;

/** The test app plus one route per permission, to exercise requirePerm beyond `/api/me`. */
function withPermRoutes(t: TestApp) {
  const requirePerm = makeRequirePerm(new Tokens(TEST_SECRET, t.clock), t.users);
  for (const perm of ['read', 'write', 'admin'] as const) {
    t.app.get(`/api/test/${perm}`, requirePerm(perm), (c) => c.json({ ok: perm, email: c.get('user').email }));
    t.app.post(`/api/test/${perm}`, requirePerm(perm), (c) => c.json({ ok: perm }));
  }
  return t;
}

async function sessionFor(t: TestApp, email: string): Promise<string> {
  return new Tokens(TEST_SECRET, t.clock).signSession(email);
}

const withCookie = (token: string, extra: Record<string, string> = {}) => ({
  headers: { cookie: `${SESSION_COOKIE}=${token}`, ...extra },
});

describe('GET /api/health', () => {
  it('answers without a session and without touching storage', async () => {
    const t = makeTestApp();
    t.users.get = () => Promise.reject(new Error('must not be called'));
    const res = await t.app.request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});

describe('authorization matrix', () => {
  const users: Record<string, Permission[]> = {
    'reader@example.com': ['read'],
    'writer@example.com': ['read', 'write'],
    'admin@example.com': ['read', 'write', 'admin'],
    'writeonly@example.com': ['write'],
    'nameonly@example.com': ['site_name'],
  };
  const expected: Record<string, Record<'read' | 'write' | 'admin', number>> = {
    'reader@example.com': { read: 200, write: 403, admin: 403 },
    'writer@example.com': { read: 200, write: 200, admin: 403 },
    'admin@example.com': { read: 200, write: 200, admin: 200 },
    // Permissions don't imply each other.
    'writeonly@example.com': { read: 403, write: 200, admin: 403 },
    // `site_name` only shows the private site name (issue #46): it opens no route.
    'nameonly@example.com': { read: 403, write: 403, admin: 403 },
  };

  for (const [email, perms] of Object.entries(users)) {
    for (const perm of ['read', 'write', 'admin'] as const) {
      it(`${email} on ${perm} → ${String(expected[email]?.[perm])}`, async () => {
        const t = withPermRoutes(makeTestApp());
        t.users.add(email, perms);
        const token = await sessionFor(t, email);
        const get = await t.app.request(`/api/test/${perm}`, withCookie(token));
        expect(get.status).toBe(expected[email]?.[perm]);
        const post = await t.app.request(`/api/test/${perm}`, { method: 'POST', ...withCookie(token, csrfHeaders) });
        expect(post.status).toBe(expected[email]?.[perm]);
        if (get.status === 403) expect(await get.json()).toMatchObject({ error: { code: 'forbidden' } });
      });
    }
  }

  it('/api/me needs read and returns the user', async () => {
    const t = makeTestApp();
    t.users.add('reader@example.com', ['read']);
    t.users.add('writeonly@example.com', ['write']);
    const ok = await t.app.request('/api/me', withCookie(await sessionFor(t, 'Reader@Example.com')));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ email: 'reader@example.com', permissions: ['read'] });
    const denied = await t.app.request('/api/me', withCookie(await sessionFor(t, 'writeonly@example.com')));
    expect(denied.status).toBe(403);
  });

  it('/api/me gives the private site name only to a user with `site_name`, and only when it is set (issue #46)', async () => {
    const t = makeTestApp({ APP_NAME: 'Private Site Name' });
    t.users.add('owner@example.com', ['read', 'write', 'site_name']);
    t.users.add('newuser@example.com', ['read', 'write', 'admin']);
    const named = await t.app.request('/api/me', withCookie(await sessionFor(t, 'owner@example.com')));
    expect(await named.json()).toEqual({
      email: 'owner@example.com',
      permissions: ['read', 'write', 'site_name'],
      appName: 'Private Site Name',
    });
    // Admin alone isn't enough: a user added later sees only the public name.
    const other = await t.app.request('/api/me', withCookie(await sessionFor(t, 'newuser@example.com')));
    expect(await other.json()).not.toHaveProperty('appName');

    const unset = makeTestApp();
    unset.users.add('owner@example.com', ['read', 'site_name']);
    const res = await unset.app.request('/api/me', withCookie(await sessionFor(unset, 'owner@example.com')));
    expect(await res.json()).toEqual({ email: 'owner@example.com', permissions: ['read', 'site_name'] });
  });

  it('/api/me with only `site_name` (no read) is refused', async () => {
    const t = makeTestApp({ APP_NAME: 'Private Site Name' });
    t.users.add('nameonly@example.com', ['site_name']);
    const res = await t.app.request('/api/me', withCookie(await sessionFor(t, 'nameonly@example.com')));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('Private Site Name');
  });

  it.each([
    ['no cookie', undefined],
    ['a malformed cookie', 'not-a-jwt'],
    ['an empty cookie', ''],
  ])('401 with %s', async (_label, token) => {
    const t = withPermRoutes(makeTestApp());
    const res = await t.app.request('/api/me', token === undefined ? {} : withCookie(token));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: 'Sign in required.' } });
  });

  it('401 with a session signed by another secret', async () => {
    const t = makeTestApp();
    t.users.add('reader@example.com', ['read']);
    const forged = await new Tokens(Buffer.alloc(48, 1).toString('base64'), t.clock).signSession('reader@example.com');
    expect((await t.app.request('/api/me', withCookie(forged))).status).toBe(401);
  });

  it('401 with a sign-in state token used as a session (different audience)', async () => {
    const t = makeTestApp();
    t.users.add('reader@example.com', ['read']);
    const state = await new Tokens(TEST_SECRET, t.clock).signState({
      state: 'x'.repeat(43),
      verifier: 'y'.repeat(43),
      nonce: 'z'.repeat(43),
    });
    expect((await t.app.request('/api/me', withCookie(state))).status).toBe(401);
  });

  it('a removed user is refused on the next request, and the cookie is cleared', async () => {
    const t = makeTestApp();
    t.users.add('reader@example.com', ['read']);
    const token = await sessionFor(t, 'reader@example.com');
    expect((await t.app.request('/api/me', withCookie(token))).status).toBe(200);
    await t.users.remove('reader@example.com');
    const res = await t.app.request('/api/me', withCookie(token));
    expect(res.status).toBe(401);
    expect(setCookieHeader(res, SESSION_COOKIE)).toMatch(/Max-Age=0/);
  });

  it('a permission change takes effect on the next request', async () => {
    const t = withPermRoutes(makeTestApp());
    t.users.add('writer@example.com', ['read', 'write']);
    const token = await sessionFor(t, 'writer@example.com');
    expect((await t.app.request('/api/test/write', withCookie(token))).status).toBe(200);
    t.users.add('writer@example.com', ['read']);
    expect((await t.app.request('/api/test/write', withCookie(token))).status).toBe(403);
  });
});

describe('session expiry', () => {
  it('is valid just under 12 h and refused just after', async () => {
    const t = makeTestApp();
    t.users.add('reader@example.com', ['read']);
    const token = await sessionFor(t, 'reader@example.com');
    t.clock.advance(12 * HOUR - 60_000);
    expect((await t.app.request('/api/me', withCookie(token))).status).toBe(200);
    t.clock.advance(2 * 60_000);
    const res = await t.app.request('/api/me', withCookie(token));
    expect(res.status).toBe(401);
    expect(setCookieHeader(res, SESSION_COOKIE)).toMatch(/Max-Age=0/);
  });
});

describe('CSRF', () => {
  it.each([
    ['missing', {}],
    ['wrong value', { 'X-Requested-With': 'XMLHttpRequest' }],
  ])('refuses a POST with the header %s, before any session check', async (_label, headers) => {
    const t = withPermRoutes(makeTestApp());
    t.users.add('admin@example.com', ['read', 'write', 'admin']);
    const res = await t.app.request('/api/test/write', {
      method: 'POST',
      ...withCookie(await sessionFor(t, 'admin@example.com'), headers),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('applies to %s', async (method) => {
    const t = makeTestApp();
    expect((await t.app.request('/api/auth/logout', { method })).status).toBe(403);
  });

  it('accepts the right header, and GET needs none', async () => {
    const t = withPermRoutes(makeTestApp());
    t.users.add('admin@example.com', ['read', 'write', 'admin']);
    const token = await sessionFor(t, 'admin@example.com');
    expect((await t.app.request('/api/test/write', { method: 'POST', ...withCookie(token, csrfHeaders) })).status).toBe(
      200,
    );
    expect((await t.app.request('/api/test/read', withCookie(token))).status).toBe(200);
  });
});

describe('POST /api/auth/logout', () => {
  it('clears the session cookie', async () => {
    const t = makeTestApp();
    const res = await t.app.request('/api/auth/logout', { method: 'POST', headers: csrfHeaders });
    expect(res.status).toBe(204);
    const header = setCookieHeader(res, SESSION_COOKIE) ?? '';
    expect(header).toMatch(/Max-Age=0/);
    expect(header).toMatch(/Path=\//);
    expect(header).toMatch(/Secure/);
  });
});

describe('errors', () => {
  it('unknown routes are 404 not_found in the shared shape', async () => {
    const res = await makeTestApp().app.request('/api/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'No such endpoint.' } });
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [413, 'validation_failed'],
  ] as const)("Hono's own HTTPException %i keeps the shared shape with code %s", async (status, code) => {
    const t = makeTestApp();
    t.app.get('/api/test/throw', () => {
      throw new HTTPException(status, { message: 'library-sentinel' });
    });
    const res = await t.app.request('/api/test/throw');
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: 'The request was refused.' } });
  });

  it('a malformed JSON body is a 400 validation_failed', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const res = await t.app.request('/api/auth/test-login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...csrfHeaders },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'validation_failed' } });
  });

  it('an unexpected error is a 500 internal; only its class name is logged', async () => {
    const t = withPermRoutes(makeTestApp());
    t.users.get = () => Promise.reject(new Error('secret-sentinel from a library'));
    const res = await t.app.request('/api/me', withCookie(await sessionFor(t, 'reader@example.com')));
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: { code: 'internal', message: 'Something went wrong.' } });
    expect(body + t.logger.text()).not.toContain('sentinel');
    expect(t.logger.lines.find((l) => l.event === 'api.error')?.fields).toMatchObject({ error: 'Error' });
  });

  it('logs one line per request with method, path (no query) and status', async () => {
    const t = makeTestApp();
    await t.app.request('/api/health?code=sentinel-code');
    const line = t.logger.lines.find((l) => l.event === 'api.request');
    expect(line?.fields).toMatchObject({ method: 'GET', path: '/api/health', status: 200 });
    expect(t.logger.text()).not.toContain('sentinel');
  });
});

describe('createApp guards', () => {
  it('refuses a non-https APP_BASE_URL in production', () => {
    expect(() => makeTestApp({ NODE_ENV: 'production', APP_BASE_URL: 'http://budget.example.com' })).toThrow(/https/);
    expect(() => makeTestApp({ NODE_ENV: 'production', APP_BASE_URL: 'https://budget.example.com' })).not.toThrow();
  });

  it('serves Swagger UI only in development', async () => {
    expect((await makeTestApp({ NODE_ENV: 'development' }).app.request('/api/docs')).status).toBe(200);
    expect(
      (await makeTestApp({ NODE_ENV: 'production', APP_BASE_URL: 'https://b.example.com' }).app.request('/api/docs'))
        .status,
    ).toBe(404);
    expect((await makeTestApp().app.request('/api/docs')).status).toBe(404);
  });

  it('serves the spec to readers only', async () => {
    const t = makeTestApp();
    expect((await t.app.request('/api/openapi.json')).status).toBe(401);
    t.users.add('reader@example.com', ['read']);
    const res = await t.app.request('/api/openapi.json', withCookie(await sessionFor(t, 'reader@example.com')));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { openapi: string }).openapi).toBe('3.1.0');
  });
});
