/**
 * Google sign-in (OIDC authorization-code flow with PKCE, scopes `openid email profile`; ADR-0008). The only code that
 * talks to Google's login endpoints. Errors carry a short code and an HTTP status, never Google's message, the code,
 * or a token.
 */
import type { Clock } from '@budget-helper/app-services';
import { UserEmail } from '@budget-helper/contracts';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface SignInClaims {
  /** Lowercased. */
  email: string;
  emailVerified: boolean;
}

export interface LoginProvider {
  authorizationUrl(p: { redirectUri: string; state: string; codeChallenge: string; nonce: string }): string;
  /** Exchange the code and verify the ID token (issuer, audience, expiry, nonce). Throws `LoginError`. */
  signIn(p: { code: string; codeVerifier: string; redirectUri: string; nonce: string }): Promise<SignInClaims>;
}

export type LoginErrorCode = 'exchange_failed' | 'exchange_timeout' | 'id_token_invalid';

export class LoginError extends Error {
  override readonly name = 'LoginError';
  constructor(
    readonly code: LoginErrorCode,
    readonly status?: number,
  ) {
    super(status === undefined ? `google sign-in failed: ${code}` : `google sign-in failed: ${code} (HTTP ${status})`);
  }
}

const TokenResponse = z.object({ id_token: z.string().min(1) });

const IdTokenClaims = z.object({
  email: z.string(),
  email_verified: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]),
  nonce: z.string(),
});

export interface GoogleLoginOptions {
  clientId: string;
  clientSecret: string;
  clock: Clock;
  fetch?: typeof fetch;
  /** Google's signing keys; tests pass a local key set. Defaults to Google's published JWKS (cached by jose). */
  jwks?: JWTVerifyGetKey;
  timeoutMs?: number;
}

export class GoogleLogin implements LoginProvider {
  private readonly fetch: typeof fetch;
  private readonly jwks: JWTVerifyGetKey;
  private readonly timeoutMs: number;

  constructor(private readonly opts: GoogleLoginOptions) {
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.jwks = opts.jwks ?? createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  authorizationUrl(p: { redirectUri: string; state: string; codeChallenge: string; nonce: string }): string {
    const url = new URL(GOOGLE_AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: p.redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state: p.state,
      nonce: p.nonce,
      code_challenge: p.codeChallenge,
      code_challenge_method: 'S256',
      // Always show the account chooser, so signing in with another account (or after a 403) is easy.
      prompt: 'select_account',
    }).toString();
    return url.toString();
  }

  async signIn(p: { code: string; codeVerifier: string; redirectUri: string; nonce: string }): Promise<SignInClaims> {
    const idToken = await this.exchange(p);
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(idToken, this.jwks, {
        issuer: GOOGLE_ISSUERS,
        audience: this.opts.clientId,
        algorithms: ['RS256'],
        currentDate: this.opts.clock.now(),
        clockTolerance: 30,
        requiredClaims: ['exp', 'iat', 'sub'],
      }));
    } catch {
      throw new LoginError('id_token_invalid');
    }
    const claims = IdTokenClaims.safeParse(payload);
    if (!claims.success || claims.data.nonce !== p.nonce) throw new LoginError('id_token_invalid');
    const email = UserEmail.safeParse(claims.data.email);
    if (!email.success) throw new LoginError('id_token_invalid');
    return { email: email.data, emailVerified: claims.data.email_verified };
  }

  private async exchange(p: { code: string; codeVerifier: string; redirectUri: string }): Promise<string> {
    let res: Response;
    try {
      res = await this.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: p.code,
          code_verifier: p.codeVerifier,
          redirect_uri: p.redirectUri,
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new LoginError(e instanceof Error && e.name === 'TimeoutError' ? 'exchange_timeout' : 'exchange_failed');
    }
    if (!res.ok) throw new LoginError('exchange_failed', res.status);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new LoginError('exchange_failed', res.status);
    }
    const parsed = TokenResponse.safeParse(body);
    if (!parsed.success) throw new LoginError('exchange_failed', res.status);
    return parsed.data.id_token;
  }
}
