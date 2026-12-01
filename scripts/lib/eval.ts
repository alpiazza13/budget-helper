/**
 * The testable parts of `pnpm eval` (ARCHITECTURE §10): building eval cases and scoring the suggester's answers.
 *
 * Cases:
 * - **fixtures**: each parser fixture with an `enrichment.expected.json` the owner filled in (description, category,
 *   period); the request comes from the fixture's `expected.json` event, routed with the scrubber's placeholder config;
 * - **history**: published suggestions in the local DB (the AI's first answer is re-asked and compared with what the
 *   owner approved); empty until publishing exists (Stage 6b);
 * - **fallback**: synthetic unparsed emails (`scripts/eval/fallback-cases.json`), scored on the final draft
 *   (relevant or not, tab, amount, date), so redaction and the amount check count too;
 * - **calcio** (Stage 5c): the calcio fixtures with an `extraction.expected.json`, plus synthetic logs
 *   (`scripts/eval/calcio-cases.json`), scored on the final row (date, duration, notes after the lead-in cut) and
 *   the team, so the date and duration checks and the notes cut count too.
 */
import {
  DecodedMessage,
  LocalDate,
  ParseResult,
  SpendingTabKey,
  type CalcioLogEvent,
  type CalcioRow,
  type Suggestion,
} from '@budget-helper/contracts';
import {
  enrichmentRequest,
  localDateOf,
  normalizeTeam,
  type BuildContext,
  type Draft,
  type PurchaseEnrichmentRequest,
} from '@budget-helper/domain';
import { z } from 'zod';

/** Routing and identity matching the scrubber's placeholders (scripts/lib/scrub.ts), as in the golden tests. */
export const EVAL_BUILD_CONTEXT: BuildContext = {
  cardRoutes: {
    'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' },
    'wellsfargo:2222': { tab: 'spending', method: 'Bilt Card' },
    'bofa:*': { tab: 'partner_spending', method: 'Credit Card' },
    'target:*': { tab: 'spending', method: 'Target Card' },
  },
  identity: {
    selfEmails: ['you@example.com'],
    selfNames: ['First Last'],
    partnerNames: ['Partner Name'],
    venmoDirectOwner: 'partner',
  },
};

export interface ExpectedEnrichment {
  description: string;
  category: string;
  period?: string;
}

export interface EnrichCase {
  name: string;
  source: 'fixture' | 'history';
  request: PurchaseEnrichmentRequest;
  expected: ExpectedEnrichment;
}

const EnrichmentExpectation = z.object({
  description: z.string().trim(),
  category: z.string().trim(),
  period: z.string().trim().optional(),
});

/** One fixture folder as read from disk: file name → content. */
export type FixtureFiles = Partial<Record<string, string>>;

/** Cases from fixture folders (`<parser>/<case>` → files). Unfilled expectations are counted, not run. */
export function fixtureEnrichCases(folders: ReadonlyMap<string, FixtureFiles>): {
  cases: EnrichCase[];
  unfilled: string[];
} {
  const cases: EnrichCase[] = [];
  const unfilled: string[] = [];
  for (const [name, files] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const raw = files['enrichment.expected.json'];
    if (raw === undefined || files['expected.json'] === undefined) continue;
    const expected = EnrichmentExpectation.parse(JSON.parse(raw));
    if (expected.description === '' || expected.category === '') {
      unfilled.push(name);
      continue;
    }
    const parsed = ParseResult.parse(JSON.parse(files['expected.json']));
    const event = parsed.kind === 'events' ? parsed.events[0] : undefined;
    const req = event === undefined ? undefined : enrichmentRequest(event, EVAL_BUILD_CONTEXT);
    if (req?.kind !== 'purchase') continue;
    cases.push({
      name,
      source: 'fixture',
      request: req.request,
      expected: {
        description: expected.description,
        category: expected.category,
        ...(expected.period === undefined || expected.period === '' ? {} : { period: expected.period }),
      },
    });
  }
  return { cases, unfilled };
}

/** Most approval-history cases one eval run uses (each one AI call): keeps `pnpm eval` bounded as approvals grow. */
export const MAX_HISTORY_CASES = 50;

/**
 * Cases from published suggestions: the request the AI got, and the row the owner approved. Only the
 * MAX_HISTORY_CASES most recently published, so a run's cost stays bounded (eval isn't counted in the daily limit).
 */
export function historyEnrichCases(
  published: readonly Suggestion[],
  build: BuildContext,
  limit = MAX_HISTORY_CASES,
): EnrichCase[] {
  const newest = [...published].sort((a, b) =>
    (b.publishedAt ?? b.updatedAt).localeCompare(a.publishedAt ?? a.updatedAt),
  );
  return newest
    .flatMap((s) => {
      if (s.parsedEvent === undefined) return [];
      const req = enrichmentRequest(s.parsedEvent, build);
      if (req?.kind !== 'purchase') return [];
      const final = s.operations.find((op) => op.type === 'append' && op.tabKey === req.request.tabKey);
      if (final?.type !== 'append' || !('category' in final.row)) return [];
      const { description, category, period } = final.row;
      return [
        {
          name: `suggestion ${s.id}`,
          source: 'history' as const,
          request: req.request,
          expected: { description, category, ...(period === undefined ? {} : { period }) },
        },
      ];
    })
    .slice(0, limit);
}

const FallbackCaseSchema = z.object({
  name: z.string().min(1),
  message: DecodedMessage,
  expected: z.object({
    relevant: z.boolean(),
    tabKey: SpendingTabKey.optional(),
    priceCents: z.number().int().optional(),
    date: LocalDate.optional(),
  }),
});
export type FallbackCase = z.infer<typeof FallbackCaseSchema>;

export function parseFallbackCases(json: string): FallbackCase[] {
  return z.object({ cases: z.array(FallbackCaseSchema) }).parse(JSON.parse(json)).cases;
}

// ---------- Calcio (Stage 5c) ----------

export interface ExpectedCalcio {
  date: string;
  durationMinutes: number;
  teamOrEvent: string;
  /** What the Notes column should hold: the log minus its lead-in, line breaks joined. */
  notes: string;
}

export interface CalcioCase {
  name: string;
  source: 'fixture' | 'synthetic';
  event: CalcioLogEvent;
  expected: ExpectedCalcio;
}

const CalcioExpectation = z.object({
  date: LocalDate,
  durationMinutes: z.number().int().min(0),
  teamOrEvent: z.string().trim(),
  notes: z.string().trim(),
});

/** Calcio fixtures with an `extraction.expected.json`: the event from `expected.json`. */
export function fixtureCalcioCases(folders: ReadonlyMap<string, FixtureFiles>): CalcioCase[] {
  const cases: CalcioCase[] = [];
  for (const [name, files] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const raw = files['extraction.expected.json'];
    if (raw === undefined || files['expected.json'] === undefined) continue;
    const parsed = ParseResult.parse(JSON.parse(files['expected.json']));
    const event = parsed.kind === 'events' ? parsed.events[0] : undefined;
    if (event?.type !== 'calcio_log') continue;
    cases.push({ name, source: 'fixture', event, expected: CalcioExpectation.parse(JSON.parse(raw)) });
  }
  return cases;
}

const CalcioCaseSchema = z.object({
  name: z.string().min(1),
  text: z.string().min(1),
  sentAt: z.iso.datetime(),
  expected: CalcioExpectation,
});

/** Synthetic calcio logs (`scripts/eval/calcio-cases.json`); the New York send date comes from `sentAt`. */
export function parseCalcioCases(json: string): CalcioCase[] {
  return z
    .object({ cases: z.array(CalcioCaseSchema) })
    .parse(JSON.parse(json))
    .cases.map((c) => ({
      name: c.name,
      source: 'synthetic' as const,
      event: { type: 'calcio_log' as const, text: c.text, sentAt: c.sentAt, sentDate: localDateOf(new Date(c.sentAt)) },
      expected: c.expected,
    }));
}

/** Score the final calcio row (after code's checks and the notes cut) and the team the AI named. */
export function scoreCalcio(
  scores: Scores,
  got: { row: CalcioRow | undefined; team: string | undefined },
  expected: ExpectedCalcio,
): Record<string, boolean> {
  return {
    date: record(scores, 'calcio: date', got.row?.date === expected.date),
    duration: record(scores, 'calcio: duration', got.row?.durationMinutes === expected.durationMinutes),
    team: record(scores, 'calcio: team', (got.team ?? '') === (normalizeTeam(expected.teamOrEvent) ?? '')),
    notes: record(scores, 'calcio: notes (exact)', sameText(got.row?.notes, expected.notes)),
  };
}

// ---------- Scoring ----------

const norm = (s: string | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const tokens = (s: string | undefined) =>
  new Set(
    norm(s)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t !== ''),
  );

/** Same text ignoring case and spacing; absent counts as empty. */
export const sameText = (a: string | undefined, b: string | undefined) => norm(a) === norm(b);

/** Word overlap (Jaccard), 0–1: a softer measure for descriptions. */
export function overlap(a: string | undefined, b: string | undefined): number {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 && y.size === 0) return 1;
  const shared = [...x].filter((t) => y.has(t)).length;
  return shared / (x.size + y.size - shared);
}

export interface Scores {
  /** field → [agreed, total] */
  readonly fields: Map<string, [number, number]>;
}

export const newScores = (): Scores => ({ fields: new Map() });

export function record(scores: Scores, field: string, ok: boolean): boolean {
  const [agree, total] = scores.fields.get(field) ?? [0, 0];
  scores.fields.set(field, [agree + (ok ? 1 : 0), total + 1]);
  return ok;
}

/** Score one enrichment; returns the per-field results for the case line. */
export function scoreEnrichment(
  scores: Scores,
  got: { description: string; category: string; period?: string | undefined },
  expected: ExpectedEnrichment,
): Record<string, boolean> {
  return {
    description: record(scores, 'description (exact)', sameText(got.description, expected.description)),
    'description~': record(
      scores,
      'description (≥50% same words)',
      overlap(got.description, expected.description) >= 0.5,
    ),
    category: record(scores, 'category', sameText(got.category, expected.category)),
    period: record(scores, 'period', sameText(got.period, expected.period)),
  };
}

/** Score the final fallback draft (`undefined` = no suggestion) against the case's expectation. */
export function scoreFallback(
  scores: Scores,
  draft: Draft | undefined,
  expected: FallbackCase['expected'],
): Record<string, boolean> {
  const out: Record<string, boolean> = {
    relevant: record(scores, 'fallback: relevant', (draft !== undefined) === expected.relevant),
  };
  if (!expected.relevant || draft === undefined) return out;
  const op = draft.operations.find((o) => o.type === 'append');
  const row = op?.type === 'append' && 'category' in op.row ? { tabKey: op.tabKey, ...op.row } : draft.draftRow;
  out.complete = record(scores, 'fallback: complete row (no fields to fill in)', op !== undefined);
  if (expected.tabKey !== undefined) out.tab = record(scores, 'fallback: tab', row?.tabKey === expected.tabKey);
  if (expected.priceCents !== undefined) {
    out.amount = record(scores, 'fallback: amount', row?.priceCents === expected.priceCents);
  }
  if (expected.date !== undefined) out.date = record(scores, 'fallback: date', row?.date === expected.date);
  return out;
}

/** The totals table, one line per field. */
export function formatScores(scores: Scores): string[] {
  const width = Math.max(0, ...[...scores.fields.keys()].map((k) => k.length));
  return [...scores.fields].map(([field, [agree, total]]) => {
    const pct = total === 0 ? '–' : `${Math.round((100 * agree) / total)}%`;
    return `  ${field.padEnd(width)}  ${String(agree).padStart(3)}/${String(total).padEnd(3)} ${pct}`;
  });
}

/** `✓ description ✗ category …` */
export const caseMarks = (results: Record<string, boolean>) =>
  Object.entries(results)
    .map(([k, ok]) => `${ok ? '✓' : '✗'} ${k}`)
    .join('  ');
