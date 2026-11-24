/**
 * Venmo dedupe (DESIGN §8). A transfer between the owner and partner usually arrives twice, once from each Venmo
 * account; both copies must produce the same key so the second is linked to the first suggestion.
 */
import type { Suggestion, VenmoPaymentEvent } from '@budget-helper/contracts';
import { addDays } from './dates.js';
import { venmoOwner, type CounterpartyClass, type IdentityConfig, type Party } from './routing.js';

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

/**
 * The keys to look up for a copy: its own date first, then the day before and after. The two copies' dates come from
 * different places (forward header vs. receive time), so near midnight or with a delivery delay they can differ by a
 * day (DESIGN §8). Empty when the payment gets no key.
 */
export function venmoDedupeLookupKeys(
  event: Pick<VenmoPaymentEvent, 'direction' | 'amountCents' | 'date'>,
  owner: Party,
  counterparty: CounterpartyClass,
): string[] {
  if (venmoDedupeKey(event, owner, counterparty) === undefined) return [];
  return [0, -1, 1].flatMap(
    (d) => venmoDedupeKey({ ...event, date: addDays(event.date, d) }, owner, counterparty) ?? [],
  );
}

export type LinkDecision = 'link' | 'already_linked' | 'separate';

/**
 * Whether a Venmo copy from `owner`'s account (message `messageId`) is the other side of the transfer in `existing`
 * (found by dedupe key). Link only when `existing` has exactly one copy so far and it came from the OTHER person's
 * account: a second copy from the same account, or a third copy, is a separate transfer of the same amount
 * (e.g. two $20 transfers on consecutive days) and gets its own suggestion.
 */
export function venmoLinkDecision(
  existing: Pick<Suggestion, 'sourceMessageIds' | 'parsedEvent'>,
  messageId: string,
  owner: Party,
  identity: Pick<IdentityConfig, 'selfEmails' | 'venmoDirectOwner'>,
): LinkDecision {
  if (existing.sourceMessageIds.includes(messageId)) return 'already_linked';
  if (existing.sourceMessageIds.length !== 1) return 'separate';
  const first = existing.parsedEvent;
  if (first?.type !== 'venmo_payment') return 'separate';
  const firstOwner = venmoOwner(first.envelope, identity);
  return firstOwner !== 'unknown' && firstOwner !== owner ? 'link' : 'separate';
}
