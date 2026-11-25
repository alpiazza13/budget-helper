/**
 * The typed API client (ARCHITECTURE §5): openapi-fetch over the generated `paths`, so a wrong path, parameter or
 * body is a type error. Responses are additionally parsed with the contracts' zod schemas (`unwrap`), so the UI
 * only ever sees data that matches them (CLAUDE.md: zod at every boundary).
 */
import type { paths } from '@budget-helper/api-client';
import { ApiError as ApiErrorBody } from '@budget-helper/contracts';
import createClient, { type Middleware } from 'openapi-fetch';
import type { z } from 'zod';

/** Every non-GET request carries this header; the API refuses state changes without it (CSRF, DESIGN §13). */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'budget-helper';

/** Where "Sign in" goes: a full-page navigation, not a fetch (ARCHITECTURE §6.1). */
export const SIGN_IN_PATH = '/api/auth/google/start';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const csrf: Middleware = {
  onRequest({ request }) {
    if (!SAFE_METHODS.has(request.method.toUpperCase())) request.headers.set(CSRF_HEADER, CSRF_VALUE);
    return request;
  },
};

export function createApiClient(baseUrl: string) {
  const client = createClient<paths>({
    baseUrl,
    credentials: 'same-origin',
    // Looked up per request, not captured at creation, so tests' fetch interception (MSW) sees every call.
    fetch: (request: Request) => globalThis.fetch(request),
  });
  client.use(csrf);
  return client;
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** The app's one client. Same origin as the page: Vite passes `/api` to the API locally, CloudFront in AWS. */
export const api: ApiClient = createApiClient(window.location.origin);

/** A failed API call: the HTTP status plus the `{ error: { code, … } }` body, when the API sent one. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** From `Retry-After` on a 429 (`rate_limited`), in seconds. */
    readonly retryAfterSeconds?: number,
  ) {
    super(`API ${status} ${code}`);
    this.name = 'ApiRequestError';
  }
}

/** The response's body did not match the contract: the client and API are out of step. */
export class UnexpectedResponseError extends Error {
  constructor() {
    super('The API answered in an unexpected shape');
    this.name = 'UnexpectedResponseError';
  }
}

function retryAfter(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (raw === null || !/^\d+$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/**
 * Turn an openapi-fetch result into validated data, or throw `ApiRequestError` (any non-2xx) or
 * `UnexpectedResponseError` (a 2xx whose body doesn't match `schema`).
 */
export function unwrap<S extends z.ZodType>(
  result: { data?: unknown; error?: unknown; response: Response },
  schema: S,
): z.infer<S> {
  const { response } = result;
  if (!response.ok) {
    const body = ApiErrorBody.safeParse(result.error);
    throw new ApiRequestError(
      response.status,
      body.success ? body.data.error.code : `http_${response.status}`,
      retryAfter(response),
    );
  }
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) throw new UnexpectedResponseError();
  return parsed.data;
}

export function isApiError(e: unknown, code?: string): e is ApiRequestError {
  return e instanceof ApiRequestError && (code === undefined || e.code === code);
}
