/** Builds the real app from validated config: DynamoDB Users, Google sign-in, the JSON logger. */
import { createPersistence, loadApiConfig, systemClock, type ApiConfig, type RawEnv } from '@budget-helper/adapters';
import type { Logger } from '@budget-helper/app-services';
import { createApp, type App } from './app.js';
import { GoogleLogin } from './auth/google-login.js';
import { jsonLogger } from './logger.js';

export interface Wired {
  app: App;
  config: ApiConfig;
  close: () => void;
}

export function wireApp(config: ApiConfig, logger: Logger = jsonLogger()): Wired {
  const persistence = createPersistence(config);
  const app = createApp({
    config,
    users: persistence.users,
    clock: systemClock,
    logger,
    login: new GoogleLogin({
      clientId: config.LOGIN_OAUTH_CLIENT_ID,
      clientSecret: config.LOGIN_OAUTH_CLIENT_SECRET,
      clock: systemClock,
    }),
  });
  return {
    app,
    config,
    close: () => {
      persistence.client.destroy();
    },
  };
}

/**
 * The Lambda runs only with `NODE_ENV=production`: `test` would enable test sign-in, and `development` would serve
 * Swagger UI and skip the https check on `APP_BASE_URL`.
 */
export function loadLambdaConfig(env: RawEnv): ApiConfig {
  const config = loadApiConfig(env);
  if (config.NODE_ENV !== 'production') {
    throw new Error(`NODE_ENV=${config.NODE_ENV} is not allowed in the Lambda (production only)`);
  }
  return config;
}
