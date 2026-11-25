/**
 * Builds the real SyncService and its Google adapters from validated config. Shared by the sync CLIs
 * (`scripts/lib/sync-wiring.ts`), the API's in-process "Sync now" and the sync Lambda (`apps/api/src/lambda/sync.ts`).
 * Moved here from scripts in Stage 6b, since apps/api may not import scripts.
 *
 * Relative paths in config (the service-account key, the blob directory) are resolved against `baseDir`: the env
 * file's directory for the CLIs and the local API, the working directory in the Lambda.
 */
import { isAbsolute, resolve } from 'node:path';
import { SyncService, type Clock, type Logger, type SuggesterPort } from '@budget-helper/app-services';
import { BedrockSuggester, createBedrockClient } from '../bedrock/bedrock-suggester.js';
import type { DataConfig, SheetsConfig, SyncConfig } from '../config.js';
import { createGmailAdapter, type GmailAdapter } from '../google/gmail-adapter.js';
import { readServiceAccountKeyFile } from '../google/service-account.js';
import type { GoogleClientOptions } from '../google/errors.js';
import { SheetsAdapter, createSheetsAdapter, createSheetsClient, tabTitlesOf } from '../google/sheets-adapter.js';
import { systemClock } from '../ids.js';
import { createBlobStore, type Repos } from '../persistence.js';
import { FakeSuggester } from '../suggester/fake-suggester.js';

const under = (base: string, p: string) => (isAbsolute(p) ? p : resolve(base, p));

/** The AWS profile Bedrock calls are signed with: BEDROCK_AWS_PROFILE, else AWS_PROFILE, else the default chain. */
export const bedrockProfileOf = (config: Pick<SyncConfig, 'BEDROCK_AWS_PROFILE' | 'AWS_PROFILE'>) =>
  config.BEDROCK_AWS_PROFILE ?? config.AWS_PROFILE;

/**
 * The suggester from config: `off` / `fake` (no AI, no network; recorded as that model ID), or Claude on Bedrock
 * signed with `BEDROCK_AWS_PROFILE` (the kill-switch role, SETUP §4) or else `AWS_PROFILE`. SSO: run
 * `aws sso login --profile <name>` when the session has expired.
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

/** A Sheets adapter with the key file resolved against `baseDir`. One per run or request (header cache). */
export function createSheetsFor(config: SheetsConfig, baseDir: string): SheetsAdapter {
  return createSheetsAdapter({
    ...config,
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: under(baseDir, config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE),
  });
}

/**
 * A factory of Sheets adapters sharing one service-account client: the key file is read and the client built once
 * (so its access token is reused), while each call gets a new adapter with its own header-check cache (DESIGN §10).
 * For the API, which needs a fresh adapter per request.
 */
export function sheetsAdapterFactory(
  config: SheetsConfig,
  baseDir: string,
  opts: GoogleClientOptions = {},
): () => SheetsAdapter {
  const key = readServiceAccountKeyFile(under(baseDir, config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE));
  const client = createSheetsClient(key, opts);
  const titles = tabTitlesOf(config);
  return () => new SheetsAdapter({ client, spreadsheetId: config.BUDGET_SPREADSHEET_ID, titles });
}

/** The blob store with `BLOB_FS_DIR` resolved against `baseDir`. */
export function createBlobStoreFor(config: DataConfig, baseDir: string) {
  return createBlobStore({
    ...config,
    ...(config.BLOB_FS_DIR === undefined ? {} : { BLOB_FS_DIR: under(baseDir, config.BLOB_FS_DIR) }),
  });
}

export interface SyncWiring {
  config: SyncConfig;
  baseDir: string;
  repos: Pick<Repos, 'emails' | 'suggestions' | 'meta' | 'rules' | 'memory' | 'lock'>;
  logger: Logger;
  clock?: Clock;
}

/** A SyncService with fresh Google adapters (one per run: each checks the mailbox and caches headers once). */
export function createSyncService(w: SyncWiring, opts: { allowFlood?: boolean } = {}): SyncService {
  const { config, baseDir, repos, logger } = w;
  const mail: GmailAdapter = createGmailAdapter(config);
  return new SyncService(
    {
      mail,
      sheets: createSheetsFor(config, baseDir),
      emails: repos.emails,
      suggestions: repos.suggestions,
      meta: repos.meta,
      rules: repos.rules,
      memory: repos.memory,
      lock: repos.lock,
      blobs: createBlobStoreFor(config, baseDir),
      suggester: createSuggester(config, logger),
      clock: w.clock ?? systemClock,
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
