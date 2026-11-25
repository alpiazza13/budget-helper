/**
 * App-issued tokens, both HS256 JWTs keyed by `SESSION_JWT_SECRET` (ADR-0008):
 * - the session (`__Host-session`, 12 h): just the user's email; permissions are re-read from Users on every request.
 * - the sign-in state (`__Host-oauth`, 10 min): `state`, the PKCE verifier and the `nonce` between start and callback.
 * Each kind has its own audience, so one can never be accepted as the other.
 */
import type { Clock } from '@budget-helper/app-services';
import { UserEmail } from '@budget-helper/contracts';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

export const SESSION_COOKIE = '__Host-session';
export const STATE_COOKIE = '__Host-oauth';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
export const STATE_TTL_SECONDS = 10 * 60;

const ISSUER = 'budget-helper';
const SESSION_AUDIENCE = 'budget-helper:session';
const STATE_AUDIENCE = 'budget-helper:oauth-state';

const StateClaims = z.object({ state: z.string().min(16), verifier: z.string().min(43), nonce: z.string().min(16) });
export type SignInState = z.infer<typeof StateClaims>;

export class Tokens {
  private readonly key: Uint8Array;

  constructor(
    secretBase64: string,
    private readonly clock: Clock,
  ) {
    this.key = new Uint8Array(Buffer.from(secretBase64, 'base64'));
    if (this.key.length < 32) throw new Error('SESSION_JWT_SECRET must be at least 32 bytes');
  }

  private nowSeconds(): number {
    return Math.floor(this.clock.now().getTime() / 1000);
  }

  private sign(claims: Record<string, unknown>, audience: string, ttlSeconds: number, subject?: string) {
    const now = this.nowSeconds();
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt(now)
      .setExpirationTime(now + ttlSeconds);
    return (subject === undefined ? jwt : jwt.setSubject(subject)).sign(this.key);
  }

  /** The payload, or undefined for anything invalid: bad signature, wrong audience, expired, malformed. */
  private async verify(token: string, audience: string) {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience,
        currentDate: this.clock.now(),
        requiredClaims: ['iat', 'exp'],
      });
      return payload;
    } catch {
      return undefined;
    }
  }

  signSession(email: string): Promise<string> {
    return this.sign({}, SESSION_AUDIENCE, SESSION_TTL_SECONDS, UserEmail.parse(email));
  }

  /** The session's (lowercased) email, or undefined if the token isn't a valid, unexpired session. */
  async verifySession(token: string): Promise<string | undefined> {
    const payload = await this.verify(token, SESSION_AUDIENCE);
    const email = UserEmail.safeParse(payload?.sub);
    return email.success ? email.data : undefined;
  }

  signState(state: SignInState): Promise<string> {
    return this.sign(StateClaims.parse(state), STATE_AUDIENCE, STATE_TTL_SECONDS);
  }

  async verifyState(token: string): Promise<SignInState | undefined> {
    const parsed = StateClaims.safeParse(await this.verify(token, STATE_AUDIENCE));
    return parsed.success ? parsed.data : undefined;
  }
}
