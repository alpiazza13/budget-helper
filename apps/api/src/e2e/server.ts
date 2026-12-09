/**
 * The API for the Playwright e2e tests (`pnpm e2e`, ADR-0022): the real `createApp` (routes, sessions, CSRF,
 * permissions, ReviewService and PublishService) over app-services' in-memory fakes with a synthetic seed, so no
 * Google, AWS, DynamoDB or `.env` is involved. `NODE_ENV=test` turns on `POST /api/auth/test-login`.
 *
 * Two control routes exist only here, on the API's own port (Vite passes only `/api` through, so the browser can't
 * reach them): `POST /__e2e/reset` reseeds everything, `GET /__e2e/sheet` returns the fake sheet's rows.
 * Never imported by the real server or the Lambda. `pnpm screenshots` starts it with `E2E_SEED=demo` (demo-seed.ts).
 */
import { randomBytes } from 'node:crypto';
import { serve } from '@hono/node-server';
import type { Clock } from '@budget-helper/app-services';
import { TabKey } from '@budget-helper/contracts';
import { createApp } from '../app.js';
import type { LoginProvider } from '../auth/google-login.js';
import { jsonLogger } from '../logger.js';
import { seedDemo } from './demo-seed.js';
import { seedWorld, servicesFor, type World } from './seed.js';

const API_PORT = Number(process.env['E2E_API_PORT'] ?? '8788');
const WEB_PORT = Number(process.env['E2E_WEB_PORT'] ?? '5174');

const clock: Clock = { now: () => new Date() };

/** Google sign-in isn't used: specs sign in with test-login. */
const noGoogle: LoginProvider = {
  authorizationUrl: () => 'about:blank',
  signIn: () => Promise.reject(new Error('Google sign-in is not available in e2e')),
};

/** `E2E_SEED=demo`: the fuller world the README screenshots are taken from (`demo-seed.ts`); otherwise the tests'. */
const seed = process.env['E2E_SEED'] === 'demo' ? seedDemo : seedWorld;

let world: World = await seed(clock);

const app = createApp({
  config: {
    NODE_ENV: 'test',
    APP_BASE_URL: `http://localhost:${String(WEB_PORT)}`,
    LOGIN_OAUTH_CLIENT_ID: 'e2e-client-id',
    LOGIN_OAUTH_CLIENT_SECRET: 'e2e-client-secret',
    SESSION_JWT_SECRET: randomBytes(48).toString('base64'),
    APP_NAME: 'Private Site Name',
  },
  // Through `world`, so a reset swaps every store at once.
  users: {
    get: (email) => world.users.get(email),
    put: (user) => world.users.put(user),
    recordLogin: (email, at) => world.users.recordLogin(email, at),
    remove: (email) => world.users.remove(email),
    list: () => world.users.list(),
  },
  clock,
  logger: jsonLogger(),
  login: noGoogle,
  services: () => servicesFor(world, clock),
});

async function control(request: Request): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  if (pathname === '/__e2e/reset' && request.method === 'POST') {
    world = await seed(clock);
    return new Response(null, { status: 204 });
  }
  if (pathname === '/__e2e/sheet' && request.method === 'GET') {
    const tabs = Object.fromEntries(
      TabKey.options.map((tab) => [
        tab,
        world.stores.sheets.rowsOf(tab).map((row, i) => ({ rowNumber: i + 2, row: row ?? null })),
      ]),
    );
    return Response.json(tabs);
  }
  return undefined;
}

serve(
  {
    fetch: async (request) => (await control(request)) ?? app.fetch(request),
    port: API_PORT,
    hostname: '127.0.0.1',
  },
  (info) => {
    console.log(`e2e API on http://127.0.0.1:${String(info.port)} (in-memory fakes, NODE_ENV=test)`);
  },
);
