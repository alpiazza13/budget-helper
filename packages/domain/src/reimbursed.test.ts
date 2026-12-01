import type { Operation, SheetSpendingRow, Suggestion } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import {
  appReimbursements,
  reimbursedDuplicateWarnings,
  reimbursementEvidenceTab,
  sheetReimbursements,
  type KnownReimbursement,
} from './reimbursed.js';

const spendingRow = (date: string, priceCents: number, method = 'Autograph Card'): SheetSpendingRow => ({
  date,
  description: 'Dinner',
  category: 'Restaurants',
  method,
  priceCents,
});
const append = (date: string, priceCents: number, tabKey: 'spending' | 'partner_spending' = 'spending'): Operation => ({
  type: 'append',
  tabKey,
  row: { date, description: 'Dinner', category: 'Restaurants', method: 'Autograph Card', priceCents },
});
const app = (paymentDate: string, amountCents: number): KnownReimbursement => ({
  tabKey: 'spending',
  amountCents,
  paymentDate,
  source: 'app',
});

describe('reimbursedDuplicateWarnings', () => {
  // The plan's case: alert $72.89, the partner's Venmo reimbursement $36.45, the row now $36.44.
  const rows = { spending: [spendingRow('2026-11-20', 3644)] };

  it('flags the reimbursed row ($72.89 − $36.45 = $36.44)', () => {
    const w = reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, [app('2026-11-22', 3645)]);
    expect(w).toEqual([
      {
        code: 'possible_duplicate',
        opIndex: 0,
        message: 'a row on this date matches this amount minus a reimbursement already applied',
      },
    ]);
  });

  it('an odd total split the other way round ($72.89 − $36.44 = $36.45)', () => {
    const w = reimbursedDuplicateWarnings(
      [append('2026-11-20', 7289)],
      { spending: [spendingRow('2026-11-20', 3645)] },
      [app('2026-11-20', 3644)],
    );
    expect(w).toHaveLength(1);
  });

  it('not when the reimbursement is outside the 21 days after the row, or before it', () => {
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, [app('2026-12-12', 3645)])).toEqual([]);
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, [app('2026-12-11', 3645)])).toHaveLength(1);
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, [app('2026-11-19', 3645)])).toEqual([]);
  });

  it('not for another tab, another date, or another amount', () => {
    const r = [app('2026-11-22', 3645)];
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289, 'partner_spending')], rows, r)).toEqual([]);
    expect(reimbursedDuplicateWarnings([append('2026-11-21', 7289)], rows, r)).toEqual([]);
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7290)], rows, r)).toEqual([]);
    expect(
      reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, [
        { ...app('2026-11-22', 3645), tabKey: 'partner_spending' },
      ]),
    ).toEqual([]);
  });

  it('leaves an exact match to the exact-match check', () => {
    const both = { spending: [spendingRow('2026-11-20', 3644), spendingRow('2026-11-20', 7289)] };
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], both, [app('2026-11-22', 3645)])).toEqual([]);
  });

  it("an app reimbursement's snapshot identifies the original row, even after two paybacks", () => {
    // $60 dinner, two friends paid $20 each: the row is $20 now, and neither payment alone explains it.
    const r: KnownReimbursement[] = [
      { ...app('2026-11-21', 2000), original: { date: '2026-11-20', priceCents: 6000 } },
      { ...app('2026-11-22', 2000), original: { date: '2026-11-20', priceCents: 4000 } },
    ];
    const w = reimbursedDuplicateWarnings(
      [append('2026-11-20', 6000)],
      { spending: [spendingRow('2026-11-20', 2000)] },
      r,
    );
    expect(w).toHaveLength(1);
  });

  it("sheet evidence (the other person's Venmo row) counts only on the row's own date", () => {
    const sheet = sheetReimbursements('spending', [spendingRow('2026-11-20', 3645, 'Venmo')]);
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, sheet)).toHaveLength(1);
    const later = sheetReimbursements('spending', [spendingRow('2026-11-22', 3645, 'Venmo')]);
    expect(reimbursedDuplicateWarnings([append('2026-11-20', 7289)], rows, later)).toEqual([]);
  });

  it('ignores adjusts and calcio appends', () => {
    const ops: Operation[] = [
      { type: 'adjust', tabKey: 'spending', deltaCents: -3645 },
      {
        type: 'append',
        tabKey: 'calcio',
        row: { date: '2026-11-20', durationMinutes: 45, location: 'X', priceCents: 0, notes: '' },
      },
    ];
    expect(reimbursedDuplicateWarnings(ops, rows, [app('2026-11-22', 3645)])).toEqual([]);
  });
});

describe('sources', () => {
  it('sheetReimbursements: only Venmo rows (any case) of the other tab', () => {
    const r = sheetReimbursements('spending', [
      spendingRow('2026-11-20', 3645, 'venmo'),
      spendingRow('2026-11-20', 1000, 'Credit Card'),
    ]);
    expect(r).toEqual([{ tabKey: 'spending', amountCents: 3645, paymentDate: '2026-11-20', source: 'sheet' }]);
    expect(reimbursementEvidenceTab('spending')).toBe('partner_spending');
    expect(reimbursementEvidenceTab('partner_spending')).toBe('spending');
  });

  it('appReimbursements: written adjusts of published Venmo suggestions', () => {
    const base = {
      id: '01JF0000000000000000000000',
      kind: 'reimbursement',
      version: 3,
      sourceMessageIds: ['m1'],
      aiOperations: [],
      opStatus: [],
      warnings: [],
      confidence: 1,
      rulesVersion: 0,
      modelId: 'fake',
      createdAt: '2026-11-22T12:00:00.000Z',
      updatedAt: '2026-11-22T12:00:00.000Z',
      parsedEvent: {
        type: 'venmo_payment',
        direction: 'received',
        counterpartyName: 'Pal Person',
        amountCents: 3645,
        note: 'dinner',
        date: '2026-11-22',
        envelope: { kind: 'direct', to: [] },
      },
      operations: [
        {
          type: 'adjust',
          tabKey: 'spending',
          deltaCents: -3645,
          rowRef: { rowNumber: 9, expected: { date: '2026-11-20', description: 'Dinner', priceCents: 7289 } },
        },
      ],
    } as unknown as Suggestion;
    expect(appReimbursements([{ ...base, status: 'published' }])).toEqual([
      {
        tabKey: 'spending',
        amountCents: 3645,
        paymentDate: '2026-11-22',
        source: 'app',
        original: { date: '2026-11-20', priceCents: 7289 },
      },
    ]);
    expect(appReimbursements([{ ...base, status: 'rejected' }])).toEqual([]);
  });
});
