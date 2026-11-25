import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { MutableClock } from '../test-helpers.js';
import { GOOGLE_AUTHORIZE_URL, GOOGLE_TOKEN_URL, GoogleLogin, LoginError } from './google-login.js';

const CLIENT_ID = 'login-client-id.apps.googleusercontent.com';
const REDIRECT = 'http://localhost:8787/api/auth/google/callback';
const NONCE = 'nonce-'.padEnd(43, 'n');

type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let signKey: PrivateKey;
let otherKey: PrivateKey;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }] });
});

const clock = new MutableClock(new Date('2026-11-24T15:00:00.000Z'));
const nowS = () => Math.floor(clock.now().getTime() / 1000);

function idToken(claims: JWTPayload = {}, opts: { key?: PrivateKey; iss?: string; aud?: string; exp?: number } = {}) {
  return new SignJWT({ email: 'Owner@Example.com', email_verified: true, nonce: NONCE, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? 'https://accounts.google.com')
    .setAudience(opts.aud ?? CLIENT_ID)
    .setSubject('1234567890')
    .setIssuedAt(nowS())
    .setExpirationTime(opts.exp ?? nowS() + 3600)
    .sign(opts.key ?? signKey);
}

interface Call {
  url: string;
  body: URLSearchParams;
}

function login(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  // GoogleLogin always calls fetch with a string URL and a string body.
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: input as string, body: new URLSearchParams(init?.body as string) });
    return respond();
  };
  const client = new GoogleLogin({
    clientId: CLIENT_ID,
    clientSecret: 'client-secret-sentinel',
    clock,
    fetch: fakeFetch,
    jwks,
  });
  return { client, calls };
}

const tokenResponse = async (token?: string) =>
  Response.json({ id_token: token ?? (await idToken()), access_token: 'access-sentinel', expires_in: 3599 });

const signIn = (client: GoogleLogin, nonce = NONCE) =>
  client.signIn({ code: 'code-sentinel', codeVerifier: 'v'.repeat(43), redirectUri: REDIRECT, nonce });

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(LoginError);
    expect((e as Error).message).not.toMatch(/sentinel/);
    return (e as LoginError).code;
  }
}

describe('GoogleLogin.authorizationUrl', () => {
  it('asks for openid email profile with PKCE S256, state and nonce', () => {
    const { client } = login(() => new Response());
    const url = new URL(
      client.authorizationUrl({ redirectUri: REDIRECT, state: 's1', codeChallenge: 'c1', nonce: 'n1' }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_AUTHORIZE_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid email profile',
      state: 's1',
      nonce: 'n1',
      code_challenge: 'c1',
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
  });
});

describe('GoogleLogin.signIn', () => {
  it('exchanges the code with the verifier and returns the verified, lowercased email', async () => {
    const { client, calls } = login(() => tokenResponse());
    expect(await signIn(client)).toEqual({ email: 'owner@example.com', emailVerified: true });
    expect(calls[0]?.url).toBe(GOOGLE_TOKEN_URL);
    expect(Object.fromEntries(calls[0]?.body ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: 'code-sentinel',
      code_verifier: 'v'.repeat(43),
      redirect_uri: REDIRECT,
      client_id: CLIENT_ID,
      client_secret: 'client-secret-sentinel',
    });
  });

  it('accepts the issuer without https and email_verified as a string', async () => {
    const token = await idToken({ email_verified: 'true' }, { iss: 'accounts.google.com' });
    const { client } = login(() => tokenResponse(token));
    expect((await signIn(client)).emailVerified).toBe(true);
  });

  it('reports email_verified false', async () => {
    const { client } = login(async () => tokenResponse(await idToken({ email_verified: false })));
    expect((await signIn(client)).emailVerified).toBe(false);
  });

  it.each([
    ['another audience', () => idToken({}, { aud: 'someone-else.apps.googleusercontent.com' })],
    ['another issuer', () => idToken({}, { iss: 'https://evil.example.com' })],
    ['another signing key', () => idToken({}, { key: otherKey })],
    ['an expired token', () => idToken({}, { exp: nowS() - 120 })],
    ['a wrong nonce', () => idToken({ nonce: 'other-nonce' })],
    ['no nonce', () => idToken({ nonce: undefined })],
    ['no email', () => idToken({ email: undefined })],
    ['an invalid email', () => idToken({ email: 'not-an-email' })],
    ['a non-JWT', () => Promise.resolve('garbage')],
  ])('rejects %s as id_token_invalid', async (_label, make) => {
    const token = await make();
    const { client } = login(() => tokenResponse(token));
    expect(await codeOf(signIn(client))).toBe('id_token_invalid');
  });

  it('rejects an HS256 token signed with the client secret (algorithm confusion)', async () => {
    const token = await new SignJWT({ email: 'owner@example.com', email_verified: true, nonce: NONCE })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://accounts.google.com')
      .setAudience(CLIENT_ID)
      .setSubject('1')
      .setIssuedAt(nowS())
      .setExpirationTime(nowS() + 3600)
      .sign(new TextEncoder().encode('client-secret-sentinel'));
    const { client } = login(() => tokenResponse(token));
    expect(await codeOf(signIn(client))).toBe('id_token_invalid');
  });

  it.each([
    [
      'an HTTP error',
      () => Response.json({ error: 'invalid_grant', error_description: 'sentinel' }, { status: 400 }),
      400,
    ],
    ['a body without id_token', () => Response.json({ access_token: 'x' }), 200],
    ['a non-JSON body', () => new Response('<html>sentinel</html>', { status: 200 }), 200],
  ])('reports %s as exchange_failed with the status only', async (_label, respond, status) => {
    const { client } = login(respond);
    try {
      await signIn(client);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: 'exchange_failed', status });
      expect(String(e)).not.toContain('sentinel');
    }
  });

  it('reports a network failure and a timeout', async () => {
    const failing = login(() => Promise.reject(new TypeError('fetch failed sentinel')));
    expect(await codeOf(signIn(failing.client))).toBe('exchange_failed');
    const timingOut = login(() => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })));
    expect(await codeOf(signIn(timingOut.client))).toBe('exchange_timeout');
  });
});
