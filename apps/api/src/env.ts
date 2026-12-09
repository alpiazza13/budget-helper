import type { Clock, Logger, PublishService, ReviewService, UsersRepo } from '@budget-helper/app-services';
import type { ApiConfig } from '@budget-helper/adapters';
import type { User } from '@budget-helper/contracts';
import type { LoginProvider } from './auth/google-login.js';

/** The review and publish services for one request. */
export interface Services {
  publish: PublishService;
  review: ReviewService;
}

/** Everything the app needs from outside. Tests pass fakes; `server.ts` and `lambda/api.ts` pass the real ones. */
export interface AppDeps {
  config: Pick<
    ApiConfig,
    | 'NODE_ENV'
    | 'APP_BASE_URL'
    | 'LOGIN_OAUTH_CLIENT_ID'
    | 'LOGIN_OAUTH_CLIENT_SECRET'
    | 'SESSION_JWT_SECRET'
    | 'APP_NAME'
  >;
  users: UsersRepo;
  clock: Clock;
  logger: Logger;
  login: LoginProvider;
  /**
   * Fresh services for each request that needs them: each gets its own Sheets adapter, whose header check is cached
   * for its lifetime (DESIGN §10), so a header changed between requests is always caught.
   */
  services: () => Services;
}

/** Hono context variables. `user` is set only by `requirePerm`, on the routes that use it. */
export interface AppEnv {
  Variables: {
    requestId: string;
    /** The logger with this request's ID on every line. */
    log: Logger;
    user: User;
  };
}
