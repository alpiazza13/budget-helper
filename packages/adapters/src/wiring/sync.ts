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
import { ClaudeSuggester, createAnthropicClient } from '../claude/claude-suggester.js';
import type { DataConfig, SheetsConfig, SyncConfig } from '../config.js';
import { createGmailAdapter, type GmailAdapter } from '../google/gmail-adapter.js';
import { loadServiceAccountKey } from '../google/service-account.js';
import type { GoogleClientOptions } from '../google/errors.js';
import { SheetsAdapter, createSheetsClient, tabTitlesOf } from '../google/sheets-adapter.js';
import { systemClock } from '../ids.js';
import { createBlobStore, type Repos } from '../persistence.js';
import { FakeSuggester } from '../suggester/fake-suggester.js';

const under = (base: string, p: string) => (isAbsolute(p) ? p : resolve(base, p));

/**
 * The suggester from config: `off` / `fake` (no AI, no network; recorded as that model ID), or Claude through
 * Anthropic's API with `ANTHROPIC_API_KEY` (the `budget-helper` workspace, SETUP §4b).
 */
export function createSuggester(
  config: SyncConfig,
  logger: Logger,
  kind: SyncConfig['SUGGESTER'] = config.SUGGESTER,
): SuggesterPort {
  if (kind === 'fake' || kind === 'off') return new FakeSuggester(kind);
  if (config.ANTHROPIC_API_KEY === undefined || config.ANTHROPIC_MODEL_ID === undefined) {
    // loadSyncConfig already requires both with SUGGESTER=anthropic; `pnpm eval` asks for the AI regardless.
    throw new Error('ANTHROPIC_API_KEY and ANTHROPIC_MODEL_ID must be set in the env file to use the AI');
  }
  const client = createAnthropicClient({ apiKey: config.ANTHROPIC_API_KEY });
  return new ClaudeSuggester({ client, modelId: config.ANTHROPIC_MODEL_ID, logger });
}

/**
 * A Sheets adapter with the key file resolved against `baseDir` (or the key's JSON on AWS). One per run or request
 * (header cache).
 */
export function createSheetsFor(config: SheetsConfig, baseDir: string): SheetsAdapter {
  return new SheetsAdapter({
    client: createSheetsClient(loadServiceAccountKey(config, baseDir)),
    spreadsheetId: config.BUDGET_SPREADSHEET_ID,
    titles: tabTitlesOf(config),
    mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS,
    groceryStoresTitle: config.TAB_GROCERY_STORES_TITLE,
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
  const key = loadServiceAccountKey(config, baseDir);
  const client = createSheetsClient(key, opts);
  const titles = tabTitlesOf(config);
  return () =>
    new SheetsAdapter({
      client,
      spreadsheetId: config.BUDGET_SPREADSHEET_ID,
      titles,
      mfaOwesHeaders: config.MFA_MONEY_OWES_HEADERS,
      groceryStoresTitle: config.TAB_GROCERY_STORES_TITLE,
    });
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
      ...(opts.allowFlood === true ? { allowFlood: true } : {}),
    },
  );
}
