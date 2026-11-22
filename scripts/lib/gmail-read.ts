/**
 * Read-only Gmail REST calls for the developer scripts (fixtures capture, authorize check).
 * Only GET requests: these helpers never modify the mailbox. Errors carry the HTTP status only.
 */
import type { FetchLike } from './google-oauth.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailReadError extends Error {
  override readonly name = 'GmailReadError';
}

async function getJson(url: string, accessToken: string, fetchFn: FetchLike): Promise<Record<string, unknown>> {
  const res = await fetchFn(url, { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new GmailReadError(`Gmail request failed: HTTP ${res.status}`);
  const json: unknown = await res.json();
  if (!json || typeof json !== 'object') throw new GmailReadError('Gmail returned a non-object response');
  return json as Record<string, unknown>;
}

/** The authorized account's address (`users.getProfile`). */
export async function getProfileEmail(accessToken: string, fetchFn: FetchLike = fetch): Promise<string> {
  const obj = await getJson(`${API}/profile`, accessToken, fetchFn);
  if (typeof obj.emailAddress !== 'string') throw new GmailReadError('profile has no emailAddress');
  return obj.emailAddress;
}

/**
 * Up to `limit` message IDs matching a Gmail search query, newest first. Pages as needed. Includes Trash (and Spam):
 * processed alerts are trashed by hand today and stay there for 30 days, and those are the samples we want.
 */
export async function listMessageIds(
  accessToken: string,
  query: string,
  limit: number,
  fetchFn: FetchLike = fetch,
): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: query,
      maxResults: String(Math.min(limit - ids.length, 100)),
      includeSpamTrash: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const obj = await getJson(`${API}/messages?${params.toString()}`, accessToken, fetchFn);
    const messages = Array.isArray(obj.messages) ? (obj.messages as unknown[]) : [];
    for (const m of messages) {
      const id = m && typeof m === 'object' ? (m as Record<string, unknown>).id : undefined;
      if (typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id)) ids.push(id);
      if (ids.length >= limit) break;
    }
    pageToken = typeof obj.nextPageToken === 'string' ? obj.nextPageToken : undefined;
  } while (pageToken && ids.length < limit);
  return ids;
}

/** One message as raw RFC 822 bytes, plus Gmail's `internalDate` (epoch ms, when Gmail received it). */
export async function getRawMessage(
  accessToken: string,
  id: string,
  fetchFn: FetchLike = fetch,
): Promise<{ raw: Buffer; internalDate: number }> {
  const obj = await getJson(`${API}/messages/${encodeURIComponent(id)}?format=raw`, accessToken, fetchFn);
  const internalDate = Number(obj.internalDate);
  if (typeof obj.raw !== 'string' || !Number.isSafeInteger(internalDate)) {
    throw new GmailReadError('message response is missing raw content or internalDate');
  }
  return { raw: Buffer.from(obj.raw, 'base64url'), internalDate };
}
