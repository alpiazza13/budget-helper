/**
 * `pnpm sheets:lists [--env <file>]`: read-only. For each spending tab, where the app's Category and Method lists come
 * from (the Table dropdowns, or the fallbacks) and how many options each has; counts and codes only (see
 * scripts/lib/sheets-lists.ts). Reads the sheet directly, not the 6 h cache.
 */
import { parseArgs } from 'node:util';
import { SPENDING_TABS, tabListsReport } from './lib/sheets-lists.js';
import { createSheets, loadSyncEnvOrExit } from './lib/sync-wiring.js';

const { values } = parseArgs({ options: { env: { type: 'string' } } });
const env = loadSyncEnvOrExit(values.env);
const sheets = createSheets(env);
for (const tab of SPENDING_TABS) {
  for (const line of await tabListsReport(sheets, tab, env.config.CARD_ROUTES)) console.log(line);
}
