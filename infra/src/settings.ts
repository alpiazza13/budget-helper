/**
 * The one AWS environment (`prod`, DEPLOY.md). Plain constants, not private: names and prefixes only. Private values
 * (the alarm address) come from `.env.aws` at synth time; everything else private is in SSM (ADR-0029).
 */
import { resolve } from 'node:path';
import { AWS_PROD } from '@budget-helper/adapters';

export const REGION = AWS_PROD.region;
/** Table names are `<TABLE_PREFIX><Table>` (ARCHITECTURE §4). Must equal `TABLE_PREFIX` in `.env.aws`. */
export const TABLE_PREFIX = AWS_PROD.tablePrefix;
/** SSM parameters live at `<SSM_PREFIX>/{shared,api,sync}/<KEY>` (`pnpm ssm:put`). */
export const SSM_PREFIX = AWS_PROD.ssmPrefix;
export const STACK_NAMES = { data: 'BudgetHelper-Data', app: 'BudgetHelper-App' } as const;

/** Every 15 minutes (DESIGN F10, ARCHITECTURE §6.2). Owner decision D2: on from the first deploy. */
export const SYNC_SCHEDULE_MINUTES = 15;

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
export const LAMBDA_ENTRIES = {
  api: resolve(REPO_ROOT, 'apps/api/src/lambda/api.ts'),
  sync: resolve(REPO_ROOT, 'apps/api/src/lambda/sync.ts'),
} as const;
/** The web app's build output (`pnpm build:web`). */
export const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist/site');
