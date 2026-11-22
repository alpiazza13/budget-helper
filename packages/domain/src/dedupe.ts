/**
 * Venmo dedupe (DESIGN §8). A transfer between the owner and partner usually arrives twice, once from each Venmo
 * account; both copies must produce the same key so the second is linked to the first suggestion.
 */
import type { VenmoPaymentEvent } from '@budget-helper/contracts';
import type { CounterpartyClass, Party } from './routing.js';

/**
 * `venmo:{payer}:{payee}:{amountCents}:{date}` for a self↔partner transfer, otherwise `undefined`.
 *
 * Only self↔partner transfers get a key: a friend payment arrives once, and two genuine same-day, same-amount
 * payments to friends must not be merged. `event.date` must be the transaction date (for a late forward, the
 * original message's date), or the two copies won't match.
 */
export function venmoDedupeKey(
  event: Pick<VenmoPaymentEvent, 'direction' | 'amountCents' | 'date'>,
  owner: Party,
  counterparty: CounterpartyClass,
): string | undefined {
  if (counterparty === 'friend' || counterparty === owner) return undefined;
  const [payer, payee] = event.direction === 'paid' ? [owner, counterparty] : [counterparty, owner];
  return `venmo:${payer}:${payee}:${event.amountCents}:${event.date}`;
}
