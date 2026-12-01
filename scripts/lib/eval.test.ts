import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Suggestion } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './env-file.js';
import { buildDraft, enrichmentRequest, placeholderCalcio } from '@budget-helper/domain';
import {
  EVAL_BUILD_CONTEXT,
  MAX_HISTORY_CASES,
  fixtureCalcioCases,
  fixtureEnrichCases,
  formatScores,
  historyEnrichCases,
  newScores,
  overlap,
  parseCalcioCases,
  parseFallbackCases,
  sameText,
  scoreCalcio,
  scoreEnrichment,
  scoreFallback,
  type FixtureFiles,
} from './eval.js';

describe('calcio cases (Stage 5c)', () => {
  const fixtureRoot = resolve(REPO_ROOT, 'packages/domain/test/fixtures/calcio-update');
  const folders = new Map<string, FixtureFiles>(
    readdirSync(fixtureRoot).map((name) => {
      const files: FixtureFiles = {};
      for (const f of ['expected.json', 'extraction.expected.json']) {
        const path = join(fixtureRoot, name, f);
        if (existsSync(path)) files[f] = readFileSync(path, 'utf8');
      }
      return [`calcio-update/${name}`, files];
    }),
  );

  it('reads both calcio fixtures and the synthetic cases, with New York send dates', () => {
    expect(fixtureCalcioCases(folders).map((c) => c.name)).toEqual(['calcio-update/log-1', 'calcio-update/log-2']);
    const synthetic = parseCalcioCases(readFileSync(resolve(REPO_ROOT, 'scripts/eval/calcio-cases.json'), 'utf8'));
    expect(synthetic.length).toBeGreaterThanOrEqual(4);
    // 00:20 New York on 11/13 (05:20 UTC).
    expect(synthetic[0]?.event.sentDate).toBe('2026-11-13');
  });

  it('a perfect answer scores every field: the expected notes are what the lead-in cut gives', () => {
    for (const c of fixtureCalcioCases(folders)) {
      const req = enrichmentRequest(c.event, EVAL_BUILD_CONTEXT);
      if (req?.kind !== 'calcio') throw new Error('not calcio');
      const leadIn = c.name.endsWith('log-1') ? '11/8, 45 minutes,' : 'Yesterday 11/10, 45 minutes,';
      const draft = buildDraft(c.event, EVAL_BUILD_CONTEXT, {
        kind: 'calcio',
        read: 'ai',
        value: { ...c.expected, leadIn, confidence: 1 },
      });
      const op = draft.operations[0];
      const row = op?.type === 'append' && op.tabKey === 'calcio' ? op.row : undefined;
      const scores = newScores();
      expect(scoreCalcio(scores, { row, team: draft.calcioTeam }, c.expected)).toEqual({
        date: true,
        duration: true,
        team: true,
        notes: true,
      });
    }
  });

  it('placeholders miss duration, team and notes', () => {
    const [c] = fixtureCalcioCases(folders);
    if (!c) throw new Error('no case');
    const draft = buildDraft(c.event, EVAL_BUILD_CONTEXT, {
      kind: 'calcio',
      read: 'placeholder',
      value: placeholderCalcio(c.event),
    });
    const op = draft.operations[0];
    const row = op?.type === 'append' && op.tabKey === 'calcio' ? op.row : undefined;
    expect(scoreCalcio(newScores(), { row, team: draft.calcioTeam }, c.expected)).toEqual({
      date: true,
      duration: false,
      team: false,
      notes: false,
    });
  });
});

const card = JSON.stringify({
  kind: 'events',
  parserId: 'wellsfargo-card',
  events: [
    {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      last4: '1111',
      amountCents: 2350,
      merchantRaw: 'CORNER DELI',
      date: '2026-11-20',
    },
  ],
});
const filled = JSON.stringify({ _hint: 'x', description: 'lunch from deli', category: 'Food', period: '' });
const blank = JSON.stringify({ description: '', category: '', period: '' });

describe('fixtureEnrichCases', () => {
  it('builds requests from expected.json and skips unfilled expectations', () => {
    const folders = new Map<string, FixtureFiles>([
      ['wellsfargo-card/a', { 'expected.json': card, 'enrichment.expected.json': filled }],
      ['wellsfargo-card/b', { 'expected.json': card, 'enrichment.expected.json': blank }],
      ['wellsfargo-card/c', { 'expected.json': card }],
    ]);
    const { cases, unfilled } = fixtureEnrichCases(folders);
    expect(unfilled).toEqual(['wellsfargo-card/b']);
    expect(cases).toEqual([
      {
        name: 'wellsfargo-card/a',
        source: 'fixture',
        request: expect.objectContaining({ source: 'card', tabKey: 'spending', merchantRaw: 'CORNER DELI' }) as unknown,
        expected: { description: 'lunch from deli', category: 'Food' },
      },
    ]);
  });

  it('every committed enrichment.expected.json is valid and belongs to a fixture the AI is asked about', () => {
    const root = resolve(REPO_ROOT, 'packages/domain/test/fixtures');
    const folders = new Map<string, FixtureFiles>();
    let templates = 0;
    for (const parser of readdirSync(root)) {
      for (const name of readdirSync(join(root, parser))) {
        const dir = join(root, parser, name);
        if (!existsSync(join(dir, 'enrichment.expected.json'))) continue;
        templates++;
        // Pretend every template is filled, to check each one maps to a purchase request.
        const raw = JSON.parse(readFileSync(join(dir, 'enrichment.expected.json'), 'utf8')) as Record<string, unknown>;
        folders.set(`${parser}/${name}`, {
          'expected.json': readFileSync(join(dir, 'expected.json'), 'utf8'),
          'enrichment.expected.json': JSON.stringify({ ...raw, description: 'd', category: 'c' }),
        });
      }
    }
    expect(templates).toBeGreaterThanOrEqual(17);
    expect(fixtureEnrichCases(folders).cases).toHaveLength(templates);
  });
});

describe('historyEnrichCases', () => {
  it('pairs the AI request with the row the owner approved', () => {
    const s = {
      id: '01JD0000000000000000000000',
      updatedAt: '2026-11-21T12:00:00.000Z',
      parsedEvent: (JSON.parse(card) as { events: Suggestion['parsedEvent'][] }).events[0],
      operations: [
        {
          type: 'append',
          tabKey: 'spending',
          row: {
            date: '2026-11-20',
            description: 'deli lunch',
            category: 'Food',
            method: 'Autograph Card',
            priceCents: 2350,
          },
        },
      ],
    } as unknown as Suggestion;
    expect(historyEnrichCases([s, { ...s, parsedEvent: undefined }], EVAL_BUILD_CONTEXT)).toEqual([
      expect.objectContaining({ source: 'history', expected: { description: 'deli lunch', category: 'Food' } }),
    ]);

    // Bounded: only the most recently published, newest first.
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...s,
      id: `01JD${String(i).padStart(22, '0')}`,
      publishedAt: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T12:00:00.000Z`,
    }));
    const limited = historyEnrichCases(many, EVAL_BUILD_CONTEXT, 5);
    expect(limited).toHaveLength(5);
    expect(historyEnrichCases(many, EVAL_BUILD_CONTEXT)).toHaveLength(MAX_HISTORY_CASES);
  });
});

describe('scoring', () => {
  it('compares text ignoring case and spacing, with a softer word-overlap measure', () => {
    expect(sameText(' Lunch  from deli', 'lunch from deli')).toBe(true);
    expect(sameText(undefined, '')).toBe(true);
    expect(overlap('lunch from the deli', 'deli lunch')).toBe(0.5);
    expect(overlap('', '')).toBe(1);
  });

  it('scores enrichments field by field and formats totals', () => {
    const scores = newScores();
    scoreEnrichment(
      scores,
      { description: 'deli lunch', category: 'Food' },
      { description: 'deli lunch', category: 'Food' },
    );
    scoreEnrichment(
      scores,
      { description: 'x', category: 'Food', period: 'p' },
      { description: 'y', category: 'Gifts' },
    );
    expect(scores.fields.get('description (exact)')).toEqual([1, 2]);
    expect(scores.fields.get('category')).toEqual([1, 2]);
    expect(scores.fields.get('period')).toEqual([1, 2]);
    expect(formatScores(scores)[0]).toMatch(/description \(exact\)\s+1\/2\s+50%/);
  });

  it('scores the final fallback draft: relevance, completeness, tab, amount and date', () => {
    const scores = newScores();
    const append = {
      kind: 'fallback' as const,
      operations: [
        {
          type: 'append' as const,
          tabKey: 'spending' as const,
          row: { date: '2026-11-20', description: 'd', category: 'c', method: 'Cash', priceCents: 1500 },
        },
      ],
      warnings: [],
      confidence: 0.5,
    };
    expect(
      scoreFallback(scores, append, { relevant: true, tabKey: 'spending', priceCents: 1500, date: '2026-11-19' }),
    ).toEqual({ relevant: true, complete: true, tab: true, amount: true, date: false });
    expect(scoreFallback(scores, undefined, { relevant: false })).toEqual({ relevant: true });
    const partial = { ...append, operations: [], draftRow: { description: 'd', priceCents: 1500 } };
    expect(scoreFallback(scores, partial, { relevant: true, priceCents: 1500 })).toEqual({
      relevant: true,
      complete: false,
      amount: true,
    });
  });
});

describe('fallback cases file', () => {
  it('parses, and uses only placeholder identities', () => {
    const text = readFileSync(resolve(REPO_ROOT, 'scripts/eval/fallback-cases.json'), 'utf8');
    const cases = parseFallbackCases(text);
    expect(cases.length).toBeGreaterThanOrEqual(6);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
    for (const c of cases) expect(new Date(c.message.internalDate).toISOString()).toBe('2026-11-20T17:00:00.000Z');
  });
});
