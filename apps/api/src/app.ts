/** Builds the Hono app (ARCHITECTURE §5). No AWS or Node-server specifics: `server.ts` and `lambda/api.ts` wrap it. */
import { OpenAPIHono } from '@hono/zod-openapi';
import { swaggerUI } from '@hono/swagger-ui';
import { secureHeaders } from 'hono/secure-headers';
import { Tokens } from './auth/tokens.js';
import type { AppDeps, AppEnv } from './env.js';
import { csrf } from './middleware/csrf.js';
import { notFound, onError, validationHook } from './middleware/errors.js';
import { requestContext } from './middleware/request.js';
import { makeRequirePerm } from './middleware/session.js';
import { registerAuthRoutes, registerTestLogin } from './routes/auth.js';
import { registerReviewRoutes } from './routes/review.js';
import { registerSystemRoutes } from './routes/system.js';

export const OPENAPI_INFO = { title: 'Budget Helper API', version: '0.1.0' };

export type App = OpenAPIHono<AppEnv>;

export function createApp(deps: AppDeps): App {
  const { NODE_ENV, APP_BASE_URL } = deps.config;
  // Secure cookies need https everywhere but localhost.
  if (NODE_ENV === 'production' && !APP_BASE_URL.startsWith('https://')) {
    throw new Error('APP_BASE_URL must be https in production');
  }

  const tokens = new Tokens(deps.config.SESSION_JWT_SECRET, deps.clock);
  const requirePerm = makeRequirePerm(tokens, deps.users);
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });

  app.use('*', requestContext(deps.logger));
  app.use('*', secureHeaders());
  app.use('/api/*', csrf);
  app.onError(onError);
  app.notFound(notFound);

  app.openAPIRegistry.registerComponent('securitySchemes', 'session', {
    type: 'apiKey',
    in: 'cookie',
    name: '__Host-session',
    description: 'Session cookie set by the sign-in callback (12 h).',
  });

  registerSystemRoutes(app, requirePerm, deps.config.APP_NAME);
  registerAuthRoutes(app, deps, tokens);
  registerReviewRoutes(app, deps, requirePerm);
  if (NODE_ENV === 'test') registerTestLogin(app, deps, tokens);

  // The spec itself (read permission) and, in development only, Swagger UI.
  app.get('/api/openapi.json', requirePerm('read'), (c) => c.json(openApiDocument(app)));
  if (NODE_ENV === 'development') app.get('/api/docs', swaggerUI({ url: '/api/openapi.json' }));

  return app;
}

export type OpenApiDocument = ReturnType<App['getOpenAPI31Document']>;

/** The OpenAPI 3.1 document for the routes registered with `app.openapi` (plain `app.get` routes are left out). */
export function openApiDocument(app: App): OpenApiDocument {
  return app.getOpenAPI31Document({ openapi: '3.1.0', info: OPENAPI_INFO });
}
