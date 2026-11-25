/**
 * OpenAPI-facing schemas shared by the routes. Request/response shapes come from `@budget-helper/contracts`.
 * Components are named with zod's own `.meta({ id })`: zod 4 schemas created before `@hono/zod-openapi` loads (all
 * of contracts) have no `.openapi()` method.
 */
import { ApiError, Permission, UserEmail } from '@budget-helper/contracts';
import { z } from '@hono/zod-openapi';

export const ApiErrorSchema = ApiError.meta({ id: 'ApiError' });

export const MeSchema = z
  .object({ email: UserEmail.meta({ example: 'you@example.com' }), permissions: z.array(Permission) })
  .meta({ id: 'Me' });

export const HealthSchema = z.object({ status: z.literal('ok') }).meta({ id: 'Health' });

const json = (description: string) => ({
  description,
  content: { 'application/json': { schema: ApiErrorSchema } },
});

/** The error responses a route can give, for its OpenAPI entry. */
export const errorResponses = {
  400: json('Invalid request (`validation_failed`)'),
  401: json('No valid session (`unauthorized`)'),
  403: json('Missing permission, or the CSRF header is missing (`forbidden`)'),
  500: json('Unexpected error (`internal`)'),
} as const;

export const html = (description: string) => ({
  description,
  content: { 'text/html': { schema: z.string() } },
});

/** Security requirement for routes that need a session (the `__Host-session` cookie). */
export const SESSION_SECURITY = [{ session: [] }];
