import { describe, expect, it, vi } from 'vitest';
import { LoginError } from '../auth/google-login.js';
import { pkceChallenge } from '../auth/pkce.js';
import { SESSION_COOKIE, STATE_COOKIE, Tokens } from '../auth/tokens.js';
import {
  BASE_URL,
  TEST_SECRET,
  cookiesOf,
  csrfHeaders,
  makeTestApp,
  setCookieHeader,
  type TestApp,
} from '../test-helpers.js';

const CALLBACK = '/api/auth/google/callback';

/**
 * `s` with the character `fromEnd` places from the end replaced by a different one. Tokens are random, so a fixed
 * replacement (`…A`) sometimes equals the original, and the "tampered" value is the real one (a CI flake, 1 run in
 * 64). For a JWT, use `fromEnd = 2`: the last base64url character of a 32-byte signature carries only 4 bits, so
 * changing just its 2 padding bits could decode to the same signature.
 */
function tamper(s: string, fromEnd = 1): string {
  const i = s.length - fromEnd;
  const replacement = s[i] === 'A' ? 'B' : 'A';
  return `${s.slice(0, i)}${replacement}${s.slice(i + 1)}`;
}

/** Run `/start` and return what the browser would carry to the callback. */
async function start(t: TestApp) {
  const res = await t.app.request('/api/auth/google/start');
  const location = new URL(res.headers.get('location') ?? '');
  const stateCookie = cookiesOf(res).get(STATE_COOKIE) ?? '';
  return { res, location, stateCookie, state: location.searchParams.get('state') ?? '' };
}

function callback(t: TestApp, query: Record<string, string>, stateCookie?: string) {
  const qs = new URLSearchParams(query).toString();
  return t.app.request(
    `${CALLBACK}?${qs}`,
    stateCookie === undefined ? {} : { headers: { cookie: `${STATE_COOKIE}=${stateCookie}` } },
  );
}

async function signInAs(t: TestApp, email: string, emailVerified = true) {
  t.login.claims = { email, emailVerified };
  const s = await start(t);
  return callback(t, { code: 'auth-code-sentinel', state: s.state }, s.stateCookie);
}

describe('GET /api/auth/google/start', () => {
  it('redirects with state, nonce and an S256 PKCE challenge, and sets a short-lived state cookie', async () => {
    const t = makeTestApp();
    const { res, location, stateCookie, state } = await start(t);
    expect(res.status).toBe(302);
    expect(location.searchParams.get('redirect_uri')).toBe(`${BASE_URL}${CALLBACK}`);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const saved = await new Tokens(TEST_SECRET, t.clock).verifyState(stateCookie);
    expect(saved?.state).toBe(state);
    expect(location.searchParams.get('nonce')).toBe(saved?.nonce);
    expect(location.searchParams.get('code_challenge')).toBe(await pkceChallenge(saved?.verifier ?? ''));

    const header = setCookieHeader(res, STATE_COOKIE) ?? '';
    for (const attr of ['Max-Age=600', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(header).toContain(attr);
    expect(header).not.toMatch(/Domain=/i);
  });

  it('uses fresh values on every start', async () => {
    const t = makeTestApp();
    const a = await start(t);
    const b = await start(t);
    expect(a.state).not.toBe(b.state);
  });
});

describe('GET /api/auth/google/callback', () => {
  it('signs in an allowlisted user: session cookie, lastLoginAt, redirect to /, state cookie cleared', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read', 'write']);
    const res = await signInAs(t, 'Owner@Example.com');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    const session = setCookieHeader(res, SESSION_COOKIE) ?? '';
    for (const attr of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax'])
      expect(session).toContain(attr);
    expect(await new Tokens(TEST_SECRET, t.clock).verifySession(cookiesOf(res).get(SESSION_COOKIE) ?? '')).toBe(
      'owner@example.com',
    );
    expect(setCookieHeader(res, STATE_COOKIE)).toMatch(/Max-Age=0/);
    expect(t.users.map.get('owner@example.com')?.lastLoginAt).toBe(t.clock.now().toISOString());

    // The PKCE verifier and nonce from the state cookie were passed to Google, with the same redirect URI.
    expect(t.login.calls[0]).toMatchObject({ code: 'auth-code-sentinel', redirectUri: `${BASE_URL}${CALLBACK}` });
    expect(t.logger.lines.find((l) => l.event === 'auth.login.allowed')?.fields).toMatchObject({
      email: 'owner@example.com',
    });

    // The new session works.
    const me = await t.app.request('/api/me', {
      headers: { cookie: `${SESSION_COOKIE}=${cookiesOf(res).get(SESSION_COOKIE) ?? ''}` },
    });
    expect(me.status).toBe(200);
  });

  it('gives a non-allowlisted account the 403 page, creates no record and logs the attempt', async () => {
    const t = makeTestApp();
    const res = await signInAs(t, 'stranger@example.com');
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await res.text()).toContain('stranger@example.com');
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
    expect(t.users.map.size).toBe(0);
    expect(t.logger.lines.find((l) => l.event === 'auth.login.denied')?.fields).toMatchObject({
      email: 'stranger@example.com',
      reason: 'not_allowlisted',
    });
  });

  it('escapes the email on the 403 page', async () => {
    const t = makeTestApp();
    const res = await signInAs(t, '"<b>"@example.com');
    const body = await res.text();
    expect(body).not.toContain('<b>');
    expect(body).toContain('&lt;b&gt;');
  });

  it('refuses an unverified email even if allowlisted, and neither logs nor shows the address', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const res = await signInAs(t, 'owner@example.com', false);
    expect(res.status).toBe(403);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
    expect(t.logger.lines.find((l) => l.event === 'auth.login.denied')?.fields).toEqual({
      reason: 'email_unverified',
      requestId: expect.any(String) as string,
    });
    expect(t.logger.text() + (await res.text())).not.toContain('owner@example.com');
    expect(t.users.map.get('owner@example.com')?.lastLoginAt).toBeUndefined();
  });

  it('answers a repeated query parameter with the HTML failure page and clears the state cookie', async () => {
    const t = makeTestApp();
    const s = await start(t);
    const res = await t.app.request(`${CALLBACK}?code=a&code=b&state=${s.state}`, {
      headers: { cookie: `${STATE_COOKIE}=${s.stateCookie}` },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(setCookieHeader(res, STATE_COOKIE)).toMatch(/Max-Age=0/);
    expect(t.logger.lines.find((l) => l.event === 'auth.login.failed')?.fields).toMatchObject({
      reason: 'query_invalid',
    });
    expect(t.login.calls).toHaveLength(0);
  });

  it('a failure at the very end of sign-in leaves no session cookie', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const info = t.logger.info.bind(t.logger);
    t.logger.info = (event, fields) => {
      if (event === 'auth.login.allowed') throw new Error('logger down');
      info(event, fields);
    };
    const res = await signInAs(t, 'owner@example.com');
    expect(res.status).toBe(500);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
  });

  it('answers a storage failure with an HTML 500 page, logging only the error class', async () => {
    const t = makeTestApp();
    t.users.get = () => Promise.reject(new Error('dynamo-sentinel'));
    const res = await signInAs(t, 'owner@example.com');
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
    expect(t.logger.lines.find((l) => l.event === 'api.error')?.fields).toMatchObject({ error: 'Error' });
    expect(t.logger.text() + (await res.text())).not.toContain('sentinel');
  });

  it('refuses a user removed between the allowlist check and the login record', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    t.users.recordLogin = () => Promise.resolve(false);
    const res = await signInAs(t, 'owner@example.com');
    expect(res.status).toBe(403);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
  });

  it.each([
    [
      'no state cookie',
      'state_missing',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { code: 'c', state: s.state });
      },
    ],
    [
      'a tampered state cookie',
      'state_invalid',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { code: 'c', state: s.state }, tamper(s.stateCookie, 2));
      },
    ],
    [
      'a state that does not match the cookie',
      'state_mismatch',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { code: 'c', state: tamper(s.state) }, s.stateCookie);
      },
    ],
    [
      'no state in the URL',
      'state_mismatch',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { code: 'c' }, s.stateCookie);
      },
    ],
    [
      'an expired state cookie (over 10 minutes)',
      'state_invalid',
      async (t: TestApp) => {
        const s = await start(t);
        t.clock.advance(11 * 60 * 1000);
        return callback(t, { code: 'c', state: s.state }, s.stateCookie);
      },
    ],
    [
      'no code',
      'code_missing',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { state: s.state }, s.stateCookie);
      },
    ],
    [
      'the user cancelling at Google',
      'consent_denied',
      async (t: TestApp) => {
        const s = await start(t);
        return callback(t, { error: 'access_denied', state: s.state }, s.stateCookie);
      },
    ],
  ])('fails with %s (%s), without asking Google', async (_label, reason, run) => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const res = await run(t);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
    expect(t.login.calls).toHaveLength(0);
    expect(t.logger.lines.find((l) => l.event === 'auth.login.failed')?.fields).toMatchObject({ reason });
  });

  it('tamper always changes the value, whatever the random token ends in', () => {
    for (const s of ['abcA', 'abcB', 'AAAA', 'xyAB']) {
      expect(tamper(s)).not.toBe(s);
      expect(tamper(s, 2)).not.toBe(s);
      expect(tamper(s, 2).slice(-1)).toBe(s.slice(-1)); // only the chosen character changes
    }
  });

  it('state_mismatch even when the real state happens to end in "A" (1 run in 64 did before; CI flake)', async () => {
    // All-zero random bytes: state, verifier and nonce are all "AAAA…A".
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((a) => {
      if (a instanceof Uint8Array) a.fill(0);
      return a;
    });
    try {
      const t = makeTestApp();
      t.users.add('owner@example.com', ['read']);
      const s = await start(t);
      expect(s.state.endsWith('A')).toBe(true);
      const res = await callback(t, { code: 'c', state: tamper(s.state) }, s.stateCookie);
      expect(res.status).toBe(400);
      expect(t.login.calls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('a state cookie from one sign-in cannot be replayed with another sign-in’s state', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const a = await start(t);
    const b = await start(t);
    expect((await callback(t, { code: 'c', state: b.state }, a.stateCookie)).status).toBe(400);
  });

  it('a session token is not accepted as the state cookie', async () => {
    const t = makeTestApp();
    const session = await new Tokens(TEST_SECRET, t.clock).signSession('owner@example.com');
    const s = await start(t);
    const res = await callback(t, { code: 'c', state: s.state }, session);
    expect(res.status).toBe(400);
  });

  it('a Google failure is a 400 page with its code logged, and nothing sensitive in logs or page', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    t.login.error = new LoginError('exchange_failed', 400);
    const s = await start(t);
    const res = await callback(t, { code: 'auth-code-sentinel', state: s.state }, s.stateCookie);
    expect(res.status).toBe(400);
    expect(t.logger.lines.find((l) => l.event === 'auth.login.failed')?.fields).toMatchObject({
      reason: 'exchange_failed',
      status: 400,
    });
    const everything = (await res.text()) + t.logger.text();
    for (const secret of ['auth-code-sentinel', 'login-client-secret-sentinel', s.state, s.stateCookie]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('never logs the code, state, cookies or the client secret on success', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const res = await signInAs(t, 'owner@example.com');
    const session = cookiesOf(res).get(SESSION_COOKIE) ?? '';
    const text = t.logger.text();
    for (const secret of ['auth-code-sentinel', 'login-client-secret-sentinel', session])
      expect(text).not.toContain(secret);
  });
});

describe('POST /api/auth/test-login (NODE_ENV=test only)', () => {
  const post = (t: TestApp, body: unknown, headers: Record<string, string> = csrfHeaders) =>
    t.app.request('/api/auth/test-login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('issues a real session for an allowlisted user', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    const res = await post(t, { email: 'owner@example.com' });
    expect(res.status).toBe(204);
    const token = cookiesOf(res).get(SESSION_COOKIE) ?? '';
    const me = await t.app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    expect(await me.json()).toEqual({ email: 'owner@example.com', permissions: ['read'] });
  });

  it('refuses unknown users, bad bodies and a missing CSRF header', async () => {
    const t = makeTestApp();
    t.users.add('owner@example.com', ['read']);
    expect((await post(t, { email: 'stranger@example.com' })).status).toBe(403);
    const bad = await post(t, { nope: true });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'validation_failed' } });
    expect((await post(t, { email: 'owner@example.com' }, {})).status).toBe(403);
  });

  it.each(['development', 'production'] as const)('does not exist with NODE_ENV=%s', async (NODE_ENV) => {
    const t = makeTestApp({ NODE_ENV, APP_BASE_URL: 'https://budget.example.com' });
    t.users.add('owner@example.com', ['read']);
    const res = await post(t, { email: 'owner@example.com' });
    expect(res.status).toBe(404);
    expect(cookiesOf(res).has(SESSION_COOKIE)).toBe(false);
  });
});
