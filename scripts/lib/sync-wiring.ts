/**
 * Builds the SyncService from `.env` (or `--env <file>`) for the sync CLIs. Relative paths in the env file (the
 * service-account key, the blob directory) are resolved against the env file's directory, so the commands work from
 * any working directory. The wiring itself lives in `@budget-helper/adapters` (`wiring/sync.ts`), shared with the API.
 */
import { dirname, resolve } from 'node:path';
import {
  ConfigError,
  createPersistence,
  createSheetsFor,
  createSyncService as wireSyncService,
  loadSyncConfig,
  type Persistence,
  type SyncConfig,
} from '@budget-helper/adapters';
import type { LogFields, Logger, SyncService } from '@budget-helper/app-services';
import { REPO_ROOT, readEnvFile } from './env-file.js';

export { bedrockProfileOf, createSuggester } from '@budget-helper/adapters';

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

/** A Sheets adapter with the key file resolved against the env file's directory. */
export function createSheets({ config, baseDir }: SyncEnv) {
  return createSheetsFor(config, baseDir);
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
  return wireSyncService({ config: env.config, baseDir: env.baseDir, repos: p, logger }, opts);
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
      if (verbose || event === 'sync.would_resolve' || event === 'sync.resolved') {
        console.log(`${event} ${fmt(fields)}`.trim());
      }
    },
    warn: (event, fields) => {
      console.warn(`warn ${event} ${fmt(fields)}`.trim());
    },
    error: (event, fields) => {
      console.error(`error ${event} ${fmt(fields)}`.trim());
    },
  };
}
