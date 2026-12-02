/**
 * Builds the real app from validated config: DynamoDB repositories, Google sign-in, Gmail (resolving), a fresh Sheets
 * adapter per request, the blob store, "Sync now" and the JSON logger.
 */
import {
  InProcessSyncTrigger,
  createBlobStoreFor,
  createGmailAdapter,
  createLambdaSyncTrigger,
  createPersistence,
  sheetsAdapterFactory,
  createSyncService,
  loadApiConfig,
  newId,
  systemClock,
  type ApiConfig,
  type RawEnv,
} from '@budget-helper/adapters';
import { PublishService, ReviewService, type Logger, type SyncTrigger } from '@budget-helper/app-services';
import { DEFAULT_PARTNER_REVIEW_LABEL, DEFAULT_PARTNER_TAB_LABEL } from '@budget-helper/contracts';
import { createApp, type App } from './app.js';
import { GoogleLogin } from './auth/google-login.js';
import type { Services } from './env.js';
import { jsonLogger } from './logger.js';

export interface Wired {
  app: App;
  config: ApiConfig;
  close: () => void;
}

export interface WireOptions {
  /** Directory relative paths in config (key file, blob dir) resolve against: the env file's, or the cwd. */
  baseDir: string;
  logger?: Logger;
}

export function wireApp(config: ApiConfig, opts: WireOptions): Wired {
  const logger = opts.logger ?? jsonLogger();
  const { baseDir } = opts;
  const persistence = createPersistence(config);
  const blobs = createBlobStoreFor(config, baseDir);
  // One Gmail adapter per process: it checks the token's mailbox once, before its first request.
  const mail = createGmailAdapter(config);
  // The service-account key is read and its client built once (one access token); adapters are per request.
  const newSheets = sheetsAdapterFactory(config, baseDir);
  const syncTrigger: SyncTrigger =
    config.SYNC_FUNCTION_NAME === undefined
      ? new InProcessSyncTrigger(() => createSyncService({ config, baseDir, repos: persistence, logger }), logger)
      : createLambdaSyncTrigger(config.AWS_REGION, config.SYNC_FUNCTION_NAME);

  const services = (): Services => {
    // A new Sheets adapter per request: its header check is cached for its lifetime (DESIGN §10).
    const sheets = newSheets();
    const common = {
      suggestions: persistence.suggestions,
      emails: persistence.emails,
      interactions: persistence.interactions,
    };
    return {
      publish: new PublishService({
        ...common,
        memory: persistence.memory,
        sheets,
        mail,
        lock: persistence.lock,
        clock: systemClock,
        logger,
        newId: () => newId(),
      }),
      review: new ReviewService(
        {
          ...common,
          rules: persistence.rules,
          meta: persistence.meta,
          blobs,
          sheets,
          mail,
          syncTrigger,
          clock: systemClock,
          logger,
          newId: () => newId(),
        },
        {
          partnerNames: config.PARTNER_NAMES,
          cardRoutes: config.CARD_ROUTES,
          gmailAccount: config.GMAIL_ACCOUNT,
          partnerReviewLabel: config.PARTNER_REVIEW_LABEL ?? DEFAULT_PARTNER_REVIEW_LABEL,
          partnerTabLabel: config.PARTNER_TAB_LABEL ?? DEFAULT_PARTNER_TAB_LABEL,
        },
      ),
    };
  };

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
    services,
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
 * Swagger UI and skip the https check on `APP_BASE_URL`. It also needs `SYNC_FUNCTION_NAME`: without it "Sync now"
 * would run a whole sync inside the API Lambda.
 */
export function loadLambdaConfig(env: RawEnv): ApiConfig {
  const config = loadApiConfig(env);
  if (config.NODE_ENV !== 'production') {
    throw new Error(`NODE_ENV=${config.NODE_ENV} is not allowed in the Lambda (production only)`);
  }
  if (config.SYNC_FUNCTION_NAME === undefined) throw new Error('SYNC_FUNCTION_NAME must be set in the API Lambda');
  return config;
}
