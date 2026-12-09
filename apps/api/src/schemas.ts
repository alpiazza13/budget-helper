/**
 * OpenAPI-facing schemas shared by the routes. Request/response shapes come from `@budget-helper/contracts`.
 * Components are named with zod's own `.meta({ id })`: zod 4 schemas created before `@hono/zod-openapi` loads (all
 * of contracts) have no `.openapi()` method.
 */
import { ApiError, MAX_APP_NAME, Permission, UserEmail } from '@budget-helper/contracts';
import { z } from '@hono/zod-openapi';

export const ApiErrorSchema = ApiError.meta({ id: 'ApiError' });

export const MeSchema = z
  .object({
    email: UserEmail.meta({ example: 'you@example.com' }),
    permissions: z.array(Permission),
    appName: z
      .string()
      .min(1)
      .max(MAX_APP_NAME)
      .optional()
      .meta({
        description:
          'The private site name (`APP_NAME`), only for a user with the `site_name` permission and only when it is set; ' +
          'otherwise absent, and the app shows "Budget Helper". Never logged.',
        example: 'Private Site Name',
      }),
  })
  .meta({ id: 'Me' });

export const HealthSchema = z.object({ status: z.literal('ok') }).meta({ id: 'Health' });

/** A JSON response with `schema`, for a route's OpenAPI entry. */
export const json = <T>(description: string, schema: T) => ({
  description,
  content: { 'application/json': { schema } },
});

/** An error response (`{ error: { code, message, details? } }`). */
export const jsonError = (description: string) => json(description, ApiErrorSchema);

/** The error responses a route can give, for its OpenAPI entry. */
export const errorResponses = {
  400: jsonError('Invalid request (`validation_failed`)'),
  401: jsonError('No valid session (`unauthorized`)'),
  403: jsonError('Missing permission, or the CSRF header is missing (`forbidden`)'),
  500: jsonError('Unexpected error (`internal`)'),
} as const;

export const html = (description: string) => ({
  description,
  content: { 'text/html': { schema: z.string() } },
});

/** Security requirement for routes that need a session (the `__Host-session` cookie). */
export const SESSION_SECURITY = [{ session: [] }];
