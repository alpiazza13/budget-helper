import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from '../env.js';
import type { RequirePerm } from '../middleware/session.js';
import { HealthSchema, MeSchema, SESSION_SECURITY, errorResponses } from '../schemas.js';

const healthRoute = createRoute({
  method: 'get',
  path: '/api/health',
  tags: ['system'],
  summary: 'Liveness',
  description: 'No session needed; touches no storage.',
  responses: { 200: { description: 'Up', content: { 'application/json': { schema: HealthSchema } } } },
});

/**
 * `appName` is the private site name: only for a user with `site_name`, only when `APP_NAME` is set (issue #46). It is
 * never built into the web app, whose files anyone can download on AWS.
 */
export function registerSystemRoutes(
  app: OpenAPIHono<AppEnv>,
  requirePerm: RequirePerm,
  appName: string | undefined,
): void {
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  const meRoute = createRoute({
    method: 'get',
    path: '/api/me',
    tags: ['system'],
    summary: 'The signed-in user',
    description: 'Permission: `read`. `appName` only with `site_name` too.',
    security: SESSION_SECURITY,
    middleware: [requirePerm('read')] as const,
    responses: {
      200: { description: 'The current user', content: { 'application/json': { schema: MeSchema } } },
      401: errorResponses[401],
      403: errorResponses[403],
    },
  });

  app.openapi(meRoute, (c) => {
    const user = c.get('user');
    const showName = appName !== undefined && user.permissions.includes('site_name');
    return c.json({ email: user.email, permissions: user.permissions, ...(showName ? { appName } : {}) }, 200);
  });
}
