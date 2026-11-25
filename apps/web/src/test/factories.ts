// Synthetic suggestions for the web tests: placeholder merchants and amounts only.
import type { Operation, SpendingRow, Suggestion, SuggestionDetail } from '@budget-helper/contracts';

export const ID1 = '01JD0000000000000000000001';
export const ID2 = '01JD0000000000000000000002';
export const ID3 = '01JD0000000000000000000003';

export const purchaseRow: SpendingRow = {
  date: '2026-11-20',
  description: 'Corner Grocer',
  category: 'Groceries',
  method: 'Card A',
  priceCents: 4217,
};

export const purchaseOp = { type: 'append', tabKey: 'spending', row: purchaseRow } as const satisfies Operation;

export function suggestion(over: Partial<Suggestion> = {}): Suggestion {
  const operations = over.operations ?? [purchaseOp];
  return {
    id: ID1,
    kind: 'purchase',
    status: 'pending',
    version: 0,
    sourceMessageIds: ['msg-1'],
    aiOperations: operations,
    operations,
    opStatus: operations.map((_, index) => ({ index, state: 'todo' as const })),
    warnings: [],
    confidence: 0.9,
    rulesVersion: 1,
    modelId: 'fake',
    createdAt: '2026-11-20T15:00:00.000Z',
    updatedAt: '2026-11-20T15:00:00.000Z',
    ...over,
  };
}

export function detail(s: Suggestion): SuggestionDetail {
  return {
    suggestion: s,
    emails: [
      {
        messageId: s.sourceMessageIds[0] ?? 'msg-1',
        from: 'alerts@bank.example.com',
        subject: 'You made a purchase',
        internalDate: Date.parse('2026-11-20T15:00:00.000Z'),
        disposition: 'suggested',
      },
    ],
    missingMessageIds: [],
    interactions: [],
  };
}

/** A friend paid the owner back $30 for a dinner: an adjust with no row picked yet. */
export const reimbursementOp = { type: 'adjust', tabKey: 'spending', deltaCents: -3000 } as const satisfies Operation;
