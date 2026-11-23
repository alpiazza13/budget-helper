/**
 * The one place Google client errors are handled (ADR-0016). The client libraries throw `GaxiosError`s whose message
 * quotes Google's error text (often the range, i.e. a possibly private tab title) and whose `config` holds the
 * request, i.e. the row being written. None of that may reach a log (CLAUDE.md rule 8), so every call is wrapped and
 * rethrown as a `GoogleApiError` that carries only the HTTP status and a short code. The original error is dropped on
 * purpose: no `cause`, because log serializers follow it.
 */
import { GoogleApiError } from '@budget-helper/app-services';

type Api = GoogleApiError['api'];

function record(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
}

/** A value safe to keep: an upper-case status, a lower-case OAuth error, or a Node network code. Never free text. */
function code(v: unknown): string | undefined {
  return typeof v === 'string' && /^(?:[A-Z][A-Z0-9_]{1,63}|[a-z][a-z_]{1,63})$/.test(v) ? v : undefined;
}

/** The HTTP status and short reason of a thrown client error, without anything else from it. */
export function describeGoogleError(e: unknown): { status: number | undefined; reason: string | undefined } {
  const err = record(e);
  const response = record(err?.response);
  const rawStatus = err?.status ?? response?.status;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : undefined;
  const data = record(response?.data);
  // API errors: { error: { code, status: 'PERMISSION_DENIED', message } }. OAuth errors: { error: 'invalid_grant' }.
  const apiError = record(data?.error);
  const reason = code(apiError?.status) ?? code(data?.error) ?? code(err?.code);
  return { status, reason };
}

/** Rethrow any error from `fn` as a value-free `GoogleApiError`. */
export async function callGoogle<T>(api: Api, operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const { status, reason } = describeGoogleError(e);
    throw new GoogleApiError(api, operation, status, reason);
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

/** The client-library options for `opts`. */
export function clientOptions(opts: GoogleClientOptions) {
  return {
    ...retryOptions(opts.retries ?? 3),
    ...(opts.fetchImplementation ? { fetchImplementation: opts.fetchImplementation } : {}),
  };
}

/** Auth-client options for `opts` (token requests go through the same fake in tests). */
export function authOptions(opts: GoogleClientOptions) {
  return opts.fetchImplementation ? { transporterOptions: { fetchImplementation: opts.fetchImplementation } } : {};
}
