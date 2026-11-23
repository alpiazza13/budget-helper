/**
 * Builds the SyncService from `.env` (or `--env <file>`) for the sync CLIs. Relative paths in the env file (the
 * service-account key, the blob directory) are resolved against the env file's directory, so the commands work from
 * any working directory.
 */
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  ConfigError,
  FakeSuggester,
  createBlobStore,
  createGmailAdapter,
  createPersistence,
  createSheetsAdapter,
  loadSyncConfig,
  newId,
  systemClock,
  type Persistence,
  type SyncConfig,
} from '@budget-helper/adapters';
import { SyncService, type LogFields, type Logger } from '@budget-helper/app-services';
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
  if (config.SUGGESTER !== 'fake') {
    console.error('SUGGESTER=bedrock arrives in Stage 5b. Set SUGGESTER=fake in your env file for now.');
    process.exit(1);
  }
  return { config, baseDir: dirname(envPath) };
}

const under = (base: string, p: string) => (isAbsolute(p) ? p : resolve(base, p));

/** Persistence (DynamoDB client) shared by every run of a process. */
export function syncPersistence({ config }: SyncEnv): Persistence {
  return createPersistence(config);
}

/** A SyncService with fresh Google adapters (one per run: each checks the mailbox and caches headers once). */
export function createSyncService(env: SyncEnv, p: Persistence, logger: Logger): SyncService {
  const { config, baseDir } = env;
  const blobs = createBlobStore({
    ...config,
    ...(config.BLOB_FS_DIR === undefined ? {} : { BLOB_FS_DIR: under(baseDir, config.BLOB_FS_DIR) }),
  });
  const sheets = createSheetsAdapter({
    ...config,
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: under(baseDir, config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE),
  });
  return new SyncService(
    {
      mail: createGmailAdapter(config),
      sheets,
      emails: p.emails,
      suggestions: p.suggestions,
      meta: p.meta,
      rules: p.rules,
      lock: p.lock,
      blobs,
      suggester: new FakeSuggester(),
      clock: systemClock,
      logger,
      newId: () => newId(),
    },
    {
      ingest: {
        ingestSenders: config.INGEST_SENDERS,
        selfEmails: config.SELF_EMAILS,
        calcioSubject: config.CALCIO_SUBJECT_REGEX,
      },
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
