import type { Clock, Logger, UsersRepo } from '@budget-helper/app-services';
import type { ApiConfig } from '@budget-helper/adapters';
import type { User } from '@budget-helper/contracts';
import type { LoginProvider } from './auth/google-login.js';

/** Everything the app needs from outside. Tests pass fakes; `server.ts` and `lambda/api.ts` pass the real ones. */
export interface AppDeps {
  config: Pick<
    ApiConfig,
    'NODE_ENV' | 'APP_BASE_URL' | 'LOGIN_OAUTH_CLIENT_ID' | 'LOGIN_OAUTH_CLIENT_SECRET' | 'SESSION_JWT_SECRET'
  >;
  users: UsersRepo;
  clock: Clock;
  logger: Logger;
  login: LoginProvider;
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
