/**
 * Builds the SyncService from `.env` (or `--env <file>`) for the sync CLIs. Relative paths in the env file (the
 * service-account key, the blob directory) are resolved against the env file's directory, so the commands work from
 * any working directory.
 */
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  BedrockSuggester,
  ConfigError,
  FakeSuggester,
  createBedrockClient,
  createBlobStore,
  createGmailAdapter,
  createPersistence,
  createSheetsAdapter,
  loadSyncConfig,
  systemClock,
  type Persistence,
  type SyncConfig,
} from '@budget-helper/adapters';
import { SyncService, type LogFields, type Logger, type SuggesterPort } from '@budget-helper/app-services';
import { REPO_ROOT, readEnvFile } from './env-file.js';

export interface SyncEnv {
  config: SyncConfig;
  /** Directory relative paths in the env file are resolved against. */
  baseDir: string;
}

/** Load and validate the sync config; prints a value-free error and exits on failure. */
export function loadSyncEnvOrExit(envFlag: string | undefined): SyncEnv {
  const envPath = resolve(envFlag ?? resolve(REPO_ROOT, '.env'));
  const env = readEnvFile(envPath);
  if (!env) {
    console.error(`No env file at ${envPath}. Copy .env.example to .env and fill it in (docs/SETUP.md).`);
    process.exit(1);
  }
  let config: SyncConfig;
  try {
    config = loadSyncConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }
  return { config, baseDir: dirname(envPath) };
}

/** The AWS profile Bedrock calls are signed with: BEDROCK_AWS_PROFILE, else AWS_PROFILE, else the default chain. */
export const bedrockProfileOf = (config: Pick<SyncConfig, 'BEDROCK_AWS_PROFILE' | 'AWS_PROFILE'>) =>
  config.BEDROCK_AWS_PROFILE ?? config.AWS_PROFILE;

/**
 * The suggester from config: `off` / `fake` (no AI, no network; recorded as that model ID), or Claude on Bedrock
 * signed with `BEDROCK_AWS_PROFILE` (the
 * kill-switch role, SETUP §4) or else `AWS_PROFILE`. SSO: run `aws sso login --profile <name>` when the session has
 * expired.
 */
export function createSuggester(
  config: SyncConfig,
  logger: Logger,
  kind: SyncConfig['SUGGESTER'] = config.SUGGESTER,
): SuggesterPort {
  if (kind === 'fake' || kind === 'off') return new FakeSuggester(kind);
  if (config.BEDROCK_REGION === undefined || config.BEDROCK_MODEL_ID === undefined) {
    // loadSyncConfig already requires both with SUGGESTER=bedrock; `pnpm eval` asks for Bedrock regardless.
    throw new Error('BEDROCK_REGION and BEDROCK_MODEL_ID must be set in the env file to use Bedrock');
  }
  const profile = bedrockProfileOf(config);
  const client = createBedrockClient({
    region: config.BEDROCK_REGION,
    ...(profile === undefined ? {} : { profile }),
  });
  return new BedrockSuggester({ client, modelId: config.BEDROCK_MODEL_ID, logger });
}

const under = (base: string, p: string) => (isAbsolute(p) ? p : resolve(base, p));

/** A Sheets adapter with the key file resolved against the env file's directory. */
export function createSheets({ config, baseDir }: SyncEnv) {
  return createSheetsAdapter({
    ...config,
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: under(baseDir, config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE),
  });
}

/** Persistence (DynamoDB client) shared by every run of a process. */
export function syncPersistence({ config }: SyncEnv): Persistence {
  return createPersistence(config);
}

/** A SyncService with fresh Google adapters (one per run: each checks the mailbox and caches headers once). */
export function createSyncService(
  env: SyncEnv,
  p: Persistence,
  logger: Logger,
  opts: { allowFlood?: boolean } = {},
): SyncService {
  const { config, baseDir } = env;
  const blobs = createBlobStore({
    ...config,
    ...(config.BLOB_FS_DIR === undefined ? {} : { BLOB_FS_DIR: under(baseDir, config.BLOB_FS_DIR) }),
  });
  const sheets = createSheets(env);
  return new SyncService(
    {
      mail: createGmailAdapter(config),
      sheets,
      emails: p.emails,
      suggestions: p.suggestions,
      meta: p.meta,
      rules: p.rules,
      memory: p.memory,
      lock: p.lock,
      blobs,
      suggester: createSuggester(config, logger),
      clock: systemClock,
      logger,
    },
    {
      parser: { selfEmails: config.SELF_EMAILS, calcioSubject: config.CALCIO_SUBJECT_REGEX },
      build: {
        cardRoutes: config.CARD_ROUTES,
        identity: {
          selfEmails: config.SELF_EMAILS,
          selfNames: config.SELF_NAMES,
          partnerNames: config.PARTNER_NAMES,
          venmoDirectOwner: config.VENMO_DIRECT_OWNER,
        },
      },
      autoTrashIgnored: config.AUTO_TRASH_IGNORED,
      ...(opts.allowFlood === true ? { allowFlood: true } : {}),
    },
  );
}

const fmt = (fields: LogFields | undefined) =>
  Object.entries(fields ?? {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' ');

/**
 * Console logger: warnings and errors always, info lines (one per stored message) with `--verbose`. The service only
 * logs IDs, counts and codes, so the lines are safe to print.
 */
export function consoleLogger(verbose: boolean): Logger {
  return {
    info: (event, fields) => {
      if (verbose || event === 'sync.would_trash') console.log(`${event} ${fmt(fields)}`.trim());
    },
    warn: (event, fields) => {
      console.warn(`warn ${event} ${fmt(fields)}`.trim());
    },
    error: (event, fields) => {
      console.error(`error ${event} ${fmt(fields)}`.trim());
    },
  };
}
