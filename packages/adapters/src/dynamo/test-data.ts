/** Synthetic records for the repository tests. No real names, cards or addresses. */
import type { SourceEmail, Suggestion } from '@budget-helper/contracts';
import { newId } from '../ids.js';

export function makeSuggestion(overrides: Partial<Suggestion> = {}): Suggestion {
  const at = '2026-11-20T15:00:00.000Z';
  const op = {
    type: 'append' as const,
    tabKey: 'spending' as const,
    row: { date: '2026-11-20', description: 'Coffee', category: 'Food', method: 'Card A', priceCents: 450 },
  };
  return {
    id: newId(),
    kind: 'purchase',
    status: 'pending',
    version: 0,
    sourceMessageIds: ['msg-1'],
    aiOperations: [op],
    operations: [op],
    opStatus: [{ index: 0, state: 'todo' }],
    warnings: [],
    confidence: 0.9,
    rulesVersion: 0,
    modelId: 'fake',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

export function makeEmail(overrides: Partial<SourceEmail> = {}): SourceEmail {
  return {
    messageId: `m${newId().toLowerCase()}`,
    threadId: 't1',
    from: 'Alerts <alerts@example.com>',
    subject: 'You made a purchase',
    internalDate: 1_763_650_800_000,
    disposition: 'suggested',
    suggestionIds: [],
    version: 0,
    ingestedAt: '2026-11-20T15:00:00.000Z',
    ...overrides,
  };
}
