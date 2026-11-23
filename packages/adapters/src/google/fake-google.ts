/**
 * Test-only fake of Google's HTTP APIs, plugged in as the client libraries' `fetchImplementation`, so tests exercise
 * the real request building (URLs, query parameters, bodies) and response handling. Responses are synthetic, in the
 * shapes Google documents; never recorded from a real mailbox or sheet. Not exported from the package.
 */
import type { FetchImpl } from './errors.js';

export interface FakeCall {
  method: string;
  url: URL;
  body: unknown;
}

export interface FakeRoute {
  method?: string;
  /** Matched against `pathname + search` (decoded). */
  path: RegExp;
  status?: number;
  body?: unknown;
}

const TOKEN_HOST = 'oauth2.googleapis.com';

/**
 * A fake that answers token requests itself and serves `routes` in order: each request takes the first unused route
 * that matches. An unmatched request fails the test with a 599 the client won't retry (retries are off in tests).
 */
export function fakeGoogle(routes: FakeRoute[]): {
  fetch: FetchImpl;
  calls: FakeCall[];
  tokenRequests: FakeCall[];
  /** Routes not requested yet: assert it's empty to prove every expected request (e.g. a header check) happened. */
  pending: FakeRoute[];
} {
  const pending = [...routes];
  const calls: FakeCall[] = [];
  const tokenRequests: FakeCall[] = [];
  const json = (status: number, body: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const respond = (input: string | URL | Request, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const rawBody = init?.body;
    let body: unknown = rawBody;
    if (typeof rawBody === 'string') {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = Object.fromEntries(new URLSearchParams(rawBody));
      }
    } else if (rawBody instanceof URLSearchParams) {
      body = Object.fromEntries(rawBody);
    }
    const call = { method, url, body };
    if (url.host === TOKEN_HOST) {
      tokenRequests.push(call);
      return json(200, { access_token: 'fake-access-token', expires_in: 3600, token_type: 'Bearer' });
    }
    calls.push(call);
    const target = decodeURIComponent(url.pathname + url.search);
    const i = pending.findIndex((r) => (r.method ?? 'GET') === method && r.path.test(target));
    if (i < 0) return json(599, { error: { code: 599, status: 'UNEXPECTED_REQUEST', message: `${method} ${target}` } });
    const [route] = pending.splice(i, 1);
    return json(route?.status ?? 200, route?.body ?? {});
  };
  const fetch: FetchImpl = (input, init) => Promise.resolve(respond(input, init));
  return { fetch, calls, tokenRequests, pending };
}

/** Google's error body for an API error, e.g. `apiError(403, 'PERMISSION_DENIED', '...')`. */
export function apiError(code: number, status: string, message: string) {
  return { error: { code, status, message, errors: [{ message, reason: status.toLowerCase() }] } };
}
