import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { MutableClock, TEST_SECRET } from '../test-helpers.js';
import { pkceChallenge, randomToken, safeEqual } from './pkce.js';
import { Tokens } from './tokens.js';

const state = { state: 's'.repeat(43), verifier: 'v'.repeat(43), nonce: 'n'.repeat(43) };

describe('Tokens', () => {
  it('round-trips a session with a lowercased email, and a sign-in state', async () => {
    const tokens = new Tokens(TEST_SECRET, new MutableClock());
    expect(await tokens.verifySession(await tokens.signSession('Owner@Example.com'))).toBe('owner@example.com');
    expect(await tokens.verifyState(await tokens.signState(state))).toEqual(state);
  });

  it('keeps the two kinds apart', async () => {
    const tokens = new Tokens(TEST_SECRET, new MutableClock());
    expect(await tokens.verifyState(await tokens.signSession('owner@example.com'))).toBeUndefined();
    expect(await tokens.verifySession(await tokens.signState(state))).toBeUndefined();
  });

  it('expires the state after 10 minutes', async () => {
    const clock = new MutableClock();
    const tokens = new Tokens(TEST_SECRET, clock);
    const token = await tokens.signState(state);
    clock.advance(9 * 60 * 1000);
    expect(await tokens.verifyState(token)).toEqual(state);
    clock.advance(2 * 60 * 1000);
    expect(await tokens.verifyState(token)).toBeUndefined();
  });

  it('refuses an unsigned (alg none) token and one without expiry', async () => {
    const clock = new MutableClock();
    const tokens = new Tokens(TEST_SECRET, clock);
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        sub: 'owner@example.com',
        iss: 'budget-helper',
        aud: 'budget-helper:session',
        iat: 1,
        exp: 9e9,
      }),
    ).toString('base64url');
    expect(await tokens.verifySession(`${header}.${body}.`)).toBeUndefined();

    const noExp = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('budget-helper')
      .setAudience('budget-helper:session')
      .setSubject('owner@example.com')
      .setIssuedAt()
      .sign(new Uint8Array(Buffer.from(TEST_SECRET, 'base64')));
    expect(await tokens.verifySession(noExp)).toBeUndefined();
  });

  it('needs a secret of at least 32 bytes', () => {
    expect(() => new Tokens(Buffer.alloc(16).toString('base64'), new MutableClock())).toThrow(/32 bytes/);
  });
});

describe('pkce helpers', () => {
  it('makes 43-character base64url verifiers', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(randomToken());
  });

  it('computes the RFC 7636 example challenge', async () => {
    // RFC 7636 appendix B.
    expect(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('compares strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
