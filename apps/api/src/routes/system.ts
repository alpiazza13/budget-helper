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

export function registerSystemRoutes(app: OpenAPIHono<AppEnv>, requirePerm: RequirePerm): void {
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  const meRoute = createRoute({
    method: 'get',
    path: '/api/me',
    tags: ['system'],
    summary: 'The signed-in user',
    description: 'Permission: `read`.',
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
    return c.json({ email: user.email, permissions: user.permissions }, 200);
  });
}
