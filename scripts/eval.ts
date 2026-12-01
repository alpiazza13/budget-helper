/**
 * `pnpm eval [--env <file>] [--fake] [--show] [--only enrich|fallback|calcio]` (ARCHITECTURE §10): runs the Claude
 * suggester over the eval cases and reports field-level agreement. Costs Anthropic API tokens (about 30 calls plus at
 * most 50 approval cases; about $0.10 at Haiku 5.5's price, DESIGN §12); never part of CI.
 *
 * Context is real, as in sync: the active parsing rules (local DB), and the dev sheet's categories and recent rows
 * (read-only). `--fake` runs the harness with the fake suggester (no AI calls, no cost). `--show` prints
 * the values for fixture and synthetic cases (scrubbed or made up); history cases (real approvals) never print values.
 * See scripts/lib/eval.ts for the cases and the scoring.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROMPT_VERSIONS } from '@budget-helper/adapters';
import {
  AI_CALCIO_VENUES,
  loadCalcioLocations,
  readTabLists,
  type LogFields,
  type Logger,
  type SuggestionContext,
} from '@budget-helper/app-services';
import type { SpendingTabKey, Suggestion } from '@budget-helper/contracts';
import {
  buildDraft,
  enrichmentRequest,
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
  fixtureCalcioCases,
  fixtureEnrichCases,
  formatScores,
  historyEnrichCases,
  newScores,
  parseCalcioCases,
  parseFallbackCases,
  scoreCalcio,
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
const ONLY = ['enrich', 'fallback', 'calcio'];
if (values.only !== undefined && !ONLY.includes(values.only)) {
  console.error('--only must be enrich, fallback or calcio');
  process.exit(1);
}
/** Whether this run includes a section (all of them without `--only`). */
const runs = (part: string) => values.only === undefined || values.only === part;

const env = loadSyncEnvOrExit(values.env);
const { config } = env;
const p = syncPersistence(env);

/** Token counts from the suggester's value-free log lines. */
const usage = { calls: 0, inputTokens: 0, outputTokens: 0, retries: 0 };
const logger: Logger = {
  info: (event, fields?: LogFields) => {
    if (event !== 'ai.call') return;
    usage.calls++;
    usage.inputTokens += Number(fields?.inputTokens ?? 0);
    usage.outputTokens += Number(fields?.outputTokens ?? 0);
  },
  warn: (event) => {
    if (event === 'ai.retry') usage.retries++;
  },
  error: () => undefined,
};

const fake = values.fake === true;
const suggester = createSuggester(config, logger, fake ? 'fake' : 'anthropic');
const show = values.show === true;

function readFixtures(): Map<string, FixtureFiles> {
  const root = resolve(REPO_ROOT, 'packages/domain/test/fixtures');
  const folders = new Map<string, FixtureFiles>();
  for (const parser of readdirSync(root)) {
    for (const name of readdirSync(join(root, parser))) {
      const dir = join(root, parser, name);
      const files: FixtureFiles = {};
      for (const f of ['expected.json', 'enrichment.expected.json', 'extraction.expected.json']) {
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
    // The same lists sync uses (the dropdowns, else recent rows / CARD_ROUTES), read fresh: no cache.
    const lists = await readTabLists(sheets, tab, config.CARD_ROUTES);
    vocab[tab] = lists.categories;
    methods[tab] = lists.methods;
    const next = await sheets.findNextEmptyRow(tab);
    const fromRow = Math.max(2, next - LOOKBACK);
    const rows = next - 1 >= fromRow ? await sheets.readRows(tab, { fromRow, toRow: next - 1 }) : [];
    recentRows[tab] = rows.flatMap((r) => (r.result.ok ? [r.result.row] : [])).slice(-EXAMPLES);
  }
  return { ...(rules ? { rulesText: rules.text } : {}), vocab, recentRows, methods, memory: [] };
}

/** The calcio tab's past-year venues, most recently used first (as sync gives the AI). */
async function calcioVenues(): Promise<string[]> {
  const venues = await loadCalcioLocations(
    {
      // No cache: read the sheet fresh, write nothing.
      meta: { getVocab: () => Promise.resolve(undefined), putVocab: () => Promise.resolve() },
      sheets: createSheets(env),
      clock: { now: () => new Date() },
      logger,
    },
    { logPrefix: 'eval', describe: (e) => (e instanceof Error ? e.name : 'error') },
  );
  return venues.slice(0, AI_CALCIO_VENUES);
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
    `eval: suggester ${fake ? 'fake (no AI)' : suggester.modelId}; prompts ${PROMPT_VERSIONS.join(', ')}; ` +
      `rules ${rules ? `version ${rules.version}` : 'none set'}`,
  );
  const ctx = await context();
  const scores = newScores();
  let failures = 0;

  if (runs('enrich')) {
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

  if (runs('calcio')) {
    const cases = [
      ...fixtureCalcioCases(readFixtures()),
      ...parseCalcioCases(readFileSync(resolve(REPO_ROOT, 'scripts/eval/calcio-cases.json'), 'utf8')),
    ];
    console.log(`\nCalcio: ${cases.length} case(s) (fixtures and synthetic logs)`);
    // Real venues from the dev sheet, as sync gives them; the venue itself isn't scored (it comes from memory).
    const venues = await calcioVenues();
    for (const c of cases) {
      const req = enrichmentRequest(c.event, EVAL_BUILD_CONTEXT);
      if (req?.kind !== 'calcio') continue;
      try {
        const value = await suggester.extractCalcio(req.request, {
          ...(ctx.rulesText === undefined ? {} : { rulesText: ctx.rulesText }),
          venues,
        });
        const draft = buildDraft(c.event, EVAL_BUILD_CONTEXT, {
          kind: 'calcio',
          value,
          read: fake ? 'placeholder' : 'ai',
        });
        const op = draft.operations[0];
        const row = op?.type === 'append' && op.tabKey === 'calcio' ? op.row : undefined;
        console.log(`  ${c.name}  ${caseMarks(scoreCalcio(scores, { row, team: draft.calcioTeam }, c.expected))}`);
        if (show) {
          console.log(
            `      got:      ${row?.date} | ${row?.durationMinutes} min | ${draft.calcioTeam ?? ''} | ${row?.notes}`,
          );
          console.log(
            `      expected: ${c.expected.date} | ${c.expected.durationMinutes} min | ${c.expected.teamOrEvent} | ${c.expected.notes}`,
          );
          console.log(`      lead-in:  ${JSON.stringify(value.leadIn)}`);
          console.log(`      warnings: ${draft.warnings.map((w) => w.message ?? w.code).join('; ')}`);
        }
      } catch (e) {
        failures++;
        console.log(`  ${c.name}  failed: ${e instanceof Error ? e.message.slice(0, 80) : 'error'}`);
      }
    }
  }

  if (runs('fallback')) {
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
    `\n${usage.calls} AI call(s), ${usage.retries} retr(ies), ${usage.inputTokens} input / ` +
      `${usage.outputTokens} output tokens; ${failures} case(s) failed.`,
  );
  process.exitCode = failures > 0 ? 1 : 0;
} finally {
  p.client.destroy();
}
