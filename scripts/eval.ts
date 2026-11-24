/**
 * `pnpm eval [--env <file>] [--fake] [--show] [--only enrich|fallback]` (ARCHITECTURE §10): runs the Bedrock suggester
 * over the eval cases and reports field-level agreement. Costs Bedrock tokens (about 24 calls plus at most 50 approval cases; under about $1 at Haiku 4.5's Bedrock price, DESIGN §12); never part of CI.
 *
 * Context is real, as in sync: the active parsing rules (local DB), and the dev sheet's categories and recent rows
 * (read-only). `--fake` runs the harness with the fake suggester (no network to Bedrock, no cost). `--show` prints
 * the values for fixture and synthetic cases (scrubbed or made up); history cases (real approvals) never print values.
 * See scripts/lib/eval.ts for the cases and the scoring.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROMPT_VERSIONS } from '@budget-helper/adapters';
import type { LogFields, Logger, SuggestionContext } from '@budget-helper/app-services';
import type { SpendingTabKey, Suggestion } from '@budget-helper/contracts';
import {
  VENMO_METHOD,
  fallbackDraft,
  fallbackRequest,
  isAccountSecurityMail,
  unwrapForwarded,
} from '@budget-helper/domain';
import { REPO_ROOT } from './lib/env-file.js';
import {
  EVAL_BUILD_CONTEXT,
  MAX_HISTORY_CASES,
  caseMarks,
  fixtureEnrichCases,
  formatScores,
  historyEnrichCases,
  newScores,
  parseFallbackCases,
  scoreEnrichment,
  scoreFallback,
  type FixtureFiles,
} from './lib/eval.js';
import { createSheets, createSuggester, loadSyncEnvOrExit, syncPersistence } from './lib/sync-wiring.js';

const TABS: readonly SpendingTabKey[] = ['spending', 'partner_spending'];
const LOOKBACK = 200;
const EXAMPLES = 50;

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    fake: { type: 'boolean' },
    show: { type: 'boolean' },
    only: { type: 'string' },
  },
});
if (values.only !== undefined && values.only !== 'enrich' && values.only !== 'fallback') {
  console.error('--only must be enrich or fallback');
  process.exit(1);
}

const env = loadSyncEnvOrExit(values.env);
const { config } = env;
const p = syncPersistence(env);

/** Token counts from the suggester's value-free log lines. */
const usage = { calls: 0, inputTokens: 0, outputTokens: 0, retries: 0 };
const logger: Logger = {
  info: (event, fields?: LogFields) => {
    if (event !== 'bedrock.call') return;
    usage.calls++;
    usage.inputTokens += Number(fields?.inputTokens ?? 0);
    usage.outputTokens += Number(fields?.outputTokens ?? 0);
  },
  warn: (event) => {
    if (event === 'bedrock.retry') usage.retries++;
  },
  error: () => undefined,
};

const fake = values.fake === true;
const suggester = createSuggester(config, logger, fake ? 'fake' : 'bedrock');
const show = values.show === true;

function readFixtures(): Map<string, FixtureFiles> {
  const root = resolve(REPO_ROOT, 'packages/domain/test/fixtures');
  const folders = new Map<string, FixtureFiles>();
  for (const parser of readdirSync(root)) {
    for (const name of readdirSync(join(root, parser))) {
      const dir = join(root, parser, name);
      const files: FixtureFiles = {};
      for (const f of ['expected.json', 'enrichment.expected.json']) {
        if (existsSync(join(dir, f))) files[f] = readFileSync(join(dir, f), 'utf8');
      }
      folders.set(`${parser}/${name}`, files);
    }
  }
  return folders;
}

/** Rules, categories, methods and recent rows, as sync builds them (each read once). */
async function context(): Promise<SuggestionContext> {
  const sheets = createSheets(env);
  const rules = await p.rules.getActive();
  const vocab: SuggestionContext['vocab'] = {};
  const recentRows: SuggestionContext['recentRows'] = {};
  const methods: SuggestionContext['methods'] = {};
  for (const tab of TABS) {
    vocab[tab] = await sheets.readCategoryVocab(tab);
    const next = await sheets.findNextEmptyRow(tab);
    const fromRow = Math.max(2, next - LOOKBACK);
    const rows = next - 1 >= fromRow ? await sheets.readRows(tab, { fromRow, toRow: next - 1 }) : [];
    recentRows[tab] = rows.flatMap((r) => (r.result.ok ? [r.result.row] : [])).slice(-EXAMPLES);
    methods[tab] = [
      ...new Set([
        ...Object.values(config.CARD_ROUTES)
          .filter((r) => r.tab === tab)
          .map((r) => r.method),
        VENMO_METHOD,
      ]),
    ];
  }
  return { ...(rules ? { rulesText: rules.text } : {}), vocab, recentRows, methods, memory: [] };
}

async function published(): Promise<Suggestion[]> {
  const out: Suggestion[] = [];
  let cursor: string | undefined;
  do {
    const page = await p.suggestions.listByStatus('published', { cursor });
    out.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out;
}

try {
  const rules = await p.rules.getActive();
  console.log(
    `eval: suggester ${fake ? 'fake (no Bedrock)' : suggester.modelId}; prompts ${PROMPT_VERSIONS.join(', ')}; ` +
      `rules ${rules ? `version ${rules.version}` : 'none set'}`,
  );
  const ctx = await context();
  const scores = newScores();
  let failures = 0;

  if (values.only !== 'fallback') {
    const fixtures = fixtureEnrichCases(readFixtures());
    const allPublished = await published();
    const history = historyEnrichCases(allPublished, {
      cardRoutes: config.CARD_ROUTES,
      identity: {
        selfEmails: config.SELF_EMAILS,
        selfNames: config.SELF_NAMES,
        partnerNames: config.PARTNER_NAMES,
        venmoDirectOwner: config.VENMO_DIRECT_OWNER,
      },
    });
    console.log(
      `\nEnrichment: ${fixtures.cases.length} fixture case(s), ${history.length} from approvals` +
        (allPublished.length > MAX_HISTORY_CASES
          ? ` (the newest ${MAX_HISTORY_CASES} of ${allPublished.length} published)`
          : '') +
        (fixtures.unfilled.length > 0
          ? `; ${fixtures.unfilled.length} fixture(s) not filled in yet (enrichment.expected.json)`
          : ''),
    );
    for (const c of [...fixtures.cases, ...history]) {
      const caseCtx = { ...ctx, vocab: { [c.request.tabKey]: ctx.vocab[c.request.tabKey] ?? [] } };
      try {
        const got = await suggester.enrichPurchase(c.request, { ...caseCtx, memory: [] });
        const marks = caseMarks(scoreEnrichment(scores, got, c.expected));
        console.log(`  ${c.name}  ${marks}`);
        if (show && c.source === 'fixture') {
          console.log(`      got:      ${got.description} | ${got.category} | ${got.period ?? ''}`);
          console.log(
            `      expected: ${c.expected.description} | ${c.expected.category} | ${c.expected.period ?? ''}`,
          );
        }
      } catch (e) {
        failures++;
        console.log(`  ${c.name}  failed: ${e instanceof Error ? e.message.slice(0, 80) : 'error'}`);
      }
    }
  }

  if (values.only !== 'enrich') {
    const cases = parseFallbackCases(readFileSync(resolve(REPO_ROOT, 'scripts/eval/fallback-cases.json'), 'utf8'));
    console.log(`\nFallback: ${cases.length} synthetic case(s)`);
    const { identity } = EVAL_BUILD_CONTEXT;
    for (const c of cases) {
      const view = unwrapForwarded(c.message);
      if (isAccountSecurityMail(view)) {
        console.log(`  ${c.name}  skipped: account-security mail never goes to the AI`);
        continue;
      }
      const req = fallbackRequest(view, undefined, {
        selfEmails: identity.selfEmails,
        names: { selfNames: identity.selfNames, partnerNames: identity.partnerNames },
      });
      try {
        const draft = fallbackDraft(await suggester.fallbackExtract(req, ctx), req);
        console.log(`  ${c.name}  ${caseMarks(scoreFallback(scores, draft, c.expected))}`);
        if (show) {
          const op = draft?.operations[0];
          const row = op?.type === 'append' ? { tabKey: op.tabKey, ...op.row } : draft?.draftRow;
          console.log(`      got: ${draft === undefined ? 'no suggestion' : JSON.stringify(row)}`);
          console.log(`      warnings: ${(draft?.warnings ?? []).map((w) => w.message ?? w.code).join('; ')}`);
        }
      } catch (e) {
        failures++;
        console.log(`  ${c.name}  failed: ${e instanceof Error ? e.message.slice(0, 80) : 'error'}`);
      }
    }
  }

  console.log('\nAgreement:');
  for (const line of formatScores(scores)) console.log(line);
  console.log(
    `\n${usage.calls} Bedrock call(s), ${usage.retries} retr(ies), ${usage.inputTokens} input / ` +
      `${usage.outputTokens} output tokens; ${failures} case(s) failed.`,
  );
  process.exitCode = failures > 0 ? 1 : 0;
} finally {
  p.client.destroy();
}
