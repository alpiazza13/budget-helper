/**
 * The one place Google client errors are handled (ADR-0016). The client libraries throw `GaxiosError`s whose message
 * quotes Google's error text (often the range, i.e. a possibly private tab title) and whose `config` holds the
 * request, i.e. the row being written. None of that may reach a log (CLAUDE.md rule 8), so every call is wrapped and
 * rethrown as a `GoogleApiError` that carries only the HTTP status and a short code. The original error is dropped on
 * purpose: no `cause`, because log serializers follow it.
 */
import { GoogleApiError } from '@budget-helper/app-services';
import type { TabKey } from '@budget-helper/contracts';

type Api = GoogleApiError['api'];

function record(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
}

/** OAuth 2.0 token-endpoint errors (RFC 6749 §5.2), the only lower-case codes kept. */
const OAUTH_ERRORS = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'access_denied',
]);

/**
 * A value safe to keep: an upper-case API status / Node network code (`PERMISSION_DENIED`, `ECONNRESET`) or a known
 * OAuth error. Never free text: an arbitrary lower-case word could be a name or a tab title.
 */
function code(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(v) || OAUTH_ERRORS.has(v) ? v : undefined;
}

/** The HTTP status and short reason of a thrown client error, without anything else from it. */
export function describeGoogleError(e: unknown): {
  status: number | undefined;
  reason: string | undefined;
  detail: string | undefined;
} {
  const err = record(e);
  const response = record(err?.response);
  const rawStatus = err?.status ?? response?.status;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : undefined;
  const data = record(response?.data);
  // API errors: { error: { code, status: 'PERMISSION_DENIED', message, details } }. OAuth: { error: 'invalid_grant' }.
  const apiError = record(data?.error);
  const reason = code(apiError?.status) ?? code(data?.error) ?? code(err?.code);
  // The structured cause, if Google sent one: details[] holds a google.rpc.ErrorInfo with an upper-case `reason`
  // (its `metadata` and `domain` are not kept). Same filter as `reason`, so free text never survives.
  const details = Array.isArray(apiError?.details) ? (apiError.details as unknown[]) : [];
  const info = details.map(record).find((d) => {
    const type = d?.['@type'];
    return typeof type === 'string' && type.endsWith('google.rpc.ErrorInfo');
  });
  const detail = code(info?.reason);
  return { status, reason, detail };
}

/**
 * Rethrow any error from `fn` as a value-free `GoogleApiError`. `context.tabKey` names the tab (by key) in the error,
 * so "which tab's title is wrong" is answerable without the title.
 */
export async function callGoogle<T>(
  api: Api,
  operation: string,
  fn: () => Promise<T>,
  context: { tabKey?: TabKey } = {},
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const { status, reason, detail } = describeGoogleError(e);
    throw new GoogleApiError(api, operation, status, reason, { tabKey: context.tabKey, detail });
  }
}

/** Like `callGoogle`, but a 404 returns `undefined` instead of throwing. */
export async function callGoogleOr404<T>(api: Api, operation: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await callGoogle(api, operation, fn);
  } catch (e) {
    if (e instanceof GoogleApiError && e.status === 404) return undefined;
    throw e;
  }
}

/**
 * Client options shared by both APIs: retry rate limits and server errors a few times with backoff. Every request
 * the adapters make is safe to repeat (reads, writes to a fixed range, trashing one message).
 */
export function retryOptions(retries: number) {
  return {
    retry: retries > 0,
    retryConfig: {
      retry: retries,
      noResponseRetries: retries,
      httpMethodsToRetry: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'DELETE'],
      statusCodesToRetry: [
        [429, 429],
        [500, 599],
      ],
    },
  };
}

/** The `fetch` the client libraries use; tests pass a fake that serves recorded-shape responses. */
export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GoogleClientOptions {
  /** Retries for 429/5xx and network errors (default 3). */
  retries?: number;
  /** Tests only: serve requests (API and token) from a fake instead of the network. */
  fetchImplementation?: FetchImpl;
}

/**
 * Per-request timeout. Without one a hung connection could outlast the sync lease (5 min); with it, a request and
 * its retries take a bounded time, and the sync re-checks its lease before writing anyway.
 */
export const GOOGLE_REQUEST_TIMEOUT_MS = 20_000;

/** The client-library options for `opts`. */
export function clientOptions(opts: GoogleClientOptions) {
  return {
    timeout: GOOGLE_REQUEST_TIMEOUT_MS,
    ...retryOptions(opts.retries ?? 3),
    ...(opts.fetchImplementation ? { fetchImplementation: opts.fetchImplementation } : {}),
  };
}

/** Auth-client options for `opts` (token requests go through the same fake in tests). */
export function authOptions(opts: GoogleClientOptions) {
  return opts.fetchImplementation ? { transporterOptions: { fetchImplementation: opts.fetchImplementation } } : {};
}
