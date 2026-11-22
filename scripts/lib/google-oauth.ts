/**
 * Minimal Google OAuth 2.0 for the developer scripts (loopback flow for a Desktop client, PKCE).
 * Uses `fetch` directly: no Google client library is needed for the handful of calls the scripts make.
 * Errors carry Google's error code only, never response bodies or token values.
 */
import { createHash, randomBytes } from 'node:crypto';

export const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export class GoogleOAuthError extends Error {
  override readonly name = 'GoogleOAuthError';
}

/** PKCE verifier + S256 challenge (RFC 7636). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

export function buildAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  challenge: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: opts.scope,
    state: opts.state,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    // offline + consent: always return a refresh token, even if the account approved the app before.
    access_type: 'offline',
    prompt: 'consent',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function postToken(body: Record<string, string>, fetchFn: FetchLike): Promise<Record<string, unknown>> {
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  const obj = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  if (!res.ok) {
    const code = typeof obj.error === 'string' && /^[a-z_]+$/.test(obj.error) ? obj.error : `http_${res.status}`;
    throw new GoogleOAuthError(`token request failed: ${code}`);
  }
  return obj;
}

/** Exchange an authorization code for tokens. Requires a refresh token in the response. */
export async function exchangeCode(
  client: OAuthClient,
  opts: { code: string; verifier: string; redirectUri: string },
  fetchFn: FetchLike = fetch,
): Promise<{ accessToken: string; refreshToken: string }> {
  const obj = await postToken(
    {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code: opts.code,
      code_verifier: opts.verifier,
      redirect_uri: opts.redirectUri,
      grant_type: 'authorization_code',
    },
    fetchFn,
  );
  if (typeof obj.access_token !== 'string' || typeof obj.refresh_token !== 'string') {
    throw new GoogleOAuthError('token response is missing the access or refresh token');
  }
  return { accessToken: obj.access_token, refreshToken: obj.refresh_token };
}

/** Revoke a token (and the grant behind it). Throws `GoogleOAuthError` with the HTTP status on failure. */
export async function revokeToken(token: string, fetchFn: FetchLike = fetch): Promise<void> {
  const res = await fetchFn(REVOKE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  if (!res.ok) throw new GoogleOAuthError(`revoke failed: http_${res.status}`);
}

/** Get a short-lived access token from a refresh token. */
export async function refreshAccessToken(
  client: OAuthClient,
  refreshToken: string,
  fetchFn: FetchLike = fetch,
): Promise<string> {
  const obj = await postToken(
    {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    },
    fetchFn,
  );
  if (typeof obj.access_token !== 'string') throw new GoogleOAuthError('token response is missing the access token');
  return obj.access_token;
}
