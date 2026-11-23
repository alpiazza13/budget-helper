import { describe, expect, it } from 'vitest';
import { DecodedMessage, ParseResult, ParsedEvent } from './index.js';

const purchase = {
  type: 'card_purchase',
  issuer: 'bofa',
  amountCents: 1999,
  merchantRaw: 'CORNER STORE',
  date: '2026-11-20',
};
const venmo = {
  type: 'venmo_payment',
  direction: 'received',
  counterpartyName: 'Partner Name',
  amountCents: 2500,
  note: '',
  date: '2026-11-20',
  envelope: { kind: 'forwarded', by: 'you@example.com' },
};
const calcio = {
  type: 'calcio_log',
  text: 'Yesterday 11/10, 45 minutes, rangers',
  sentAt: '2026-11-11T04:30:00.000Z',
  sentDate: '2026-11-10',
};

describe('ParsedEvent', () => {
  it('accepts each event type', () => {
    for (const e of [
      purchase,
      { ...purchase, last4: '1111' },
      venmo,
      { ...venmo, envelope: { kind: 'direct', to: ['someone@example.com'] } },
      { ...venmo, envelope: { kind: 'direct', to: [] } },
      calcio,
    ])
      expect(ParsedEvent.safeParse(e).success).toBe(true);
  });
  it('requires the To addresses on a direct envelope', () => {
    expect(ParsedEvent.safeParse({ ...venmo, envelope: { kind: 'direct' } }).success).toBe(false);
  });
  it('requires positive integer cents and a valid last 4', () => {
    expect(ParsedEvent.safeParse({ ...purchase, amountCents: 0 }).success).toBe(false);
    expect(ParsedEvent.safeParse({ ...purchase, amountCents: -5 }).success).toBe(false);
    expect(ParsedEvent.safeParse({ ...purchase, amountCents: 19.99 }).success).toBe(false);
    expect(ParsedEvent.safeParse({ ...purchase, last4: '123' }).success).toBe(false);
  });
  it('rejects unknown issuers, directions and extra fields', () => {
    expect(ParsedEvent.safeParse({ ...purchase, issuer: 'amex' }).success).toBe(false);
    expect(ParsedEvent.safeParse({ ...venmo, direction: 'requested' }).success).toBe(false);
    expect(ParsedEvent.safeParse({ ...purchase, note: 'x' }).success).toBe(false);
  });
});

describe('ParseResult', () => {
  it('accepts events, ignored and unparsed results', () => {
    expect(ParseResult.safeParse({ kind: 'events', parserId: 'bofa-card', events: [purchase] }).success).toBe(true);
    expect(ParseResult.safeParse({ kind: 'ignored', parserId: 'venmo', reason: 'venmo_request' }).success).toBe(true);
    expect(ParseResult.safeParse({ kind: 'unparsed', reason: 'no_parser' }).success).toBe(true);
  });
  it('requires at least one event and a known reason code', () => {
    expect(ParseResult.safeParse({ kind: 'events', parserId: 'venmo', events: [] }).success).toBe(false);
    expect(ParseResult.safeParse({ kind: 'unparsed', reason: 'amount was $1.2.3' }).success).toBe(false);
  });
});

describe('DecodedMessage', () => {
  it('requires id, internalDate, from and subject; bodies are optional', () => {
    const msg = { id: 'm1', internalDate: 1_794_370_500_000, from: 'Venmo <venmo@venmo.com>', subject: 'x' };
    expect(DecodedMessage.safeParse(msg).success).toBe(true);
    expect(DecodedMessage.safeParse({ ...msg, html: '<p>x</p>', text: 'x' }).success).toBe(true);
    expect(DecodedMessage.safeParse({ ...msg, internalDate: 1.5 }).success).toBe(false);
  });
});
