/** Synthetic suggestions, emails and rows for service and API tests (CLAUDE.md rule 1: no real values). */
import type { Operation, SourceEmail, SpendingRow, Suggestion, User } from '@budget-helper/contracts';

export const T0 = '2026-11-20T20:00:00.000Z';

export const USER: User = {
  email: 'you@example.com',
  permissions: ['read', 'write', 'admin'],
  createdAt: T0,
  addedBy: 'cli',
};

export const spendingRow = (over: Partial<SpendingRow> = {}): SpendingRow => ({
  date: '2026-11-20',
  description: 'Corner Deli',
  category: 'Food',
  method: 'Autograph Card',
  priceCents: 2350,
  ...over,
});

export const appendOp = (
  over: Partial<SpendingRow> = {},
  tabKey: 'spending' | 'partner_spending' = 'spending',
): Operation => ({
  type: 'append',
  tabKey,
  row: spendingRow(over),
});

/** IDs are ULID-shaped: 26 Crockford base32 characters (no I, L, O or U). */
export const sid = (n: number) => `01JSGGST${String(n).padStart(18, '0')}`;

export function suggestion(n: number, over: Partial<Suggestion> = {}): Suggestion {
  const operations = over.operations ?? [appendOp()];
  return {
    id: sid(n),
    kind: 'purchase',
    status: 'pending',
    version: 0,
    sourceMessageIds: [`m${n}`],
    aiOperations: operations,
    operations,
    opStatus: [],
    warnings: [],
    confidence: 0.5,
    rulesVersion: 0,
    modelId: 'fake',
    parsedEvent: {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      last4: '1111',
      amountCents: 2350,
      merchantRaw: 'CORNER DELI',
      date: '2026-11-20',
    },
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function email(messageId: string, over: Partial<SourceEmail> = {}): SourceEmail {
  return {
    messageId,
    threadId: `t-${messageId}`,
    from: 'Bank <alerts@example.com>',
    subject: 'You made a purchase',
    internalDate: Date.parse(T0),
    disposition: 'suggested',
    suggestionIds: [],
    version: 0,
    ingestedAt: T0,
    ...over,
  };
}
