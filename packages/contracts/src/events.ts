import { z } from 'zod';
import { Cents, IsoDateTime, LocalDate } from './primitives.js';

/**
 * Deterministic parser output (DESIGN §5, docs/PARSERS.md). Every field is a fact read from the email by code,
 * never by the AI. Amounts are positive cents; the direction of money is carried by the event type/direction.
 */

const PositiveCents = Cents.refine((n) => n > 0, 'must be positive');

/** Issuer part of a `CARD_ROUTES` key (DESIGN §7). */
export const CardIssuer = z.enum(['wellsfargo', 'bofa', 'target']);
export type CardIssuer = z.infer<typeof CardIssuer>;

export const CardPurchaseEvent = z.strictObject({
  type: z.literal('card_purchase'),
  issuer: CardIssuer,
  /** Absent when the alert doesn't show it; routing then uses the issuer's wildcard route. */
  last4: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  amountCents: PositiveCents,
  /** Merchant text as shown in the alert, trimmed of trailing location noise. Input to `normalizeMerchant`. */
  merchantRaw: z.string().min(1),
  date: LocalDate,
});
export type CardPurchaseEvent = z.infer<typeof CardPurchaseEvent>;

/**
 * How a message reached the budget inbox. Decides whose Venmo account it came from (DESIGN §7):
 * forwarded by one of SELF_EMAILS → self; sent directly → self if addressed to one of SELF_EMAILS (an auto-forward
 * keeps the original `To:`), otherwise VENMO_DIRECT_OWNER.
 */
export const Envelope = z.discriminatedUnion('kind', [
  /** `to`: the addresses in the message's `To:` header, lowercased (may be empty). */
  z.strictObject({ kind: z.literal('direct'), to: z.array(z.string().min(3)) }),
  /** `by`: the forwarder's address, lowercased. */
  z.strictObject({ kind: z.literal('forwarded'), by: z.string().min(3) }),
]);
export type Envelope = z.infer<typeof Envelope>;

export const VenmoPaymentEvent = z.strictObject({
  type: z.literal('venmo_payment'),
  /** From the account owner's point of view: `paid` = the owner paid the counterparty. */
  direction: z.enum(['paid', 'received']),
  /** The other party's display name as Venmo shows it. Classified (self/partner/friend) by routing. */
  counterpartyName: z.string().min(1),
  amountCents: PositiveCents,
  /** The payment note; may be empty. */
  note: z.string(),
  /**
   * The New York date Venmo sent the notification (for a forward: the original's date from the forwarded header, not
   * the forward's). Not Venmo's own "Date" line, which can be a day behind New York for late-evening payments.
   */
  date: LocalDate,
  envelope: Envelope,
});
export type VenmoPaymentEvent = z.infer<typeof VenmoPaymentEvent>;

/** A free-text calcio log (DESIGN §9). Fields are extracted later by the AI, relative to `sentAt` in New York. */
export const CalcioLogEvent = z.strictObject({
  type: z.literal('calcio_log'),
  text: z.string().min(1),
  sentAt: IsoDateTime,
  sentDate: LocalDate,
});
export type CalcioLogEvent = z.infer<typeof CalcioLogEvent>;

export const ParsedEvent = z.discriminatedUnion('type', [CardPurchaseEvent, VenmoPaymentEvent, CalcioLogEvent]);
export type ParsedEvent = z.infer<typeof ParsedEvent>;

/** Recognized emails that never produce a suggestion (DESIGN §4.2). */
export const IgnoredReason = z.enum(['venmo_request', 'venmo_statement']);
export type IgnoredReason = z.infer<typeof IgnoredReason>;

/** Why a message couldn't be parsed. Codes only: reasons never contain email content. */
export const UnparsedReason = z.enum([
  /** No parser matches the sender/subject. */
  'no_parser',
  /** A parser matched but the layout isn't one it knows (format drift). */
  'unrecognized_format',
  /** The amount text was missing or ambiguous (parsers never guess amounts). */
  'invalid_amount',
  'invalid_date',
  /** The parser threw; caught by the registry. */
  'parser_error',
]);
export type UnparsedReason = z.infer<typeof UnparsedReason>;

const ParserId = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** Result of parsing one message. `ignored` and `unparsed` map to the SourceEmail dispositions of the same name. */
export const ParseResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('events'), parserId: ParserId, events: z.array(ParsedEvent).min(1) }),
  z.strictObject({ kind: z.literal('ignored'), parserId: ParserId, reason: IgnoredReason }),
  z.strictObject({ kind: z.literal('unparsed'), parserId: ParserId.optional(), reason: UnparsedReason }),
]);
export type ParseResult = z.infer<typeof ParseResult>;
