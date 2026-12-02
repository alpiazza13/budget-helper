/** Edge cases per parser, on synthetic messages (the golden tests cover the real layouts). */
import type { DecodedMessage } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { buildParserRegistry, parseMessage } from './registry.js';
import { venmoNote } from './venmo.js';
import { stripWellsFargoLocation } from './wellsfargo-card.js';

const registry = buildParserRegistry({ selfEmails: ['you@example.com'], calcioSubject: /^\s*calcio update\s*$/i });
// 2026-11-21 03:30 UTC is still 2026-11-20 (22:30) in New York.
const LATE_EVENING = Date.UTC(2026, 10, 21, 3, 30);
const parse = (m: Partial<DecodedMessage> & Pick<DecodedMessage, 'from' | 'subject'>) =>
  parseMessage({ id: 'm', internalDate: LATE_EVENING, ...m }, registry);

describe('wellsfargo-card', () => {
  const wf = (text: string) =>
    parse({ from: 'Wells Fargo <alerts@notify.wellsfargo.com>', subject: 'You made a purchase over $1.00', text });
  const body = (o: { amount?: string; card?: string; merchant?: string; date?: string } = {}) =>
    [
      `You made a purchase of ${o.amount ?? '$1,234.50'}`,
      o.card ?? 'with credit card ...1111',
      `Merchant: ${o.merchant ?? 'CORNER DELI in New York, NY, USA'}`,
      `Date: ${o.date ?? '11/20/2026'}`,
    ].join('\n\n');

  it('parses comma amounts and strips the location', () => {
    expect(wf(body())).toEqual({
      kind: 'events',
      parserId: 'wellsfargo-card',
      events: [
        {
          type: 'card_purchase',
          issuer: 'wellsfargo',
          last4: '1111',
          amountCents: 123450,
          merchantRaw: 'CORNER DELI',
          date: '2026-11-20',
        },
      ],
    });
  });
  it('omits last4 when the alert does not show it', () => {
    const r = wf(body({ card: 'with your card' }));
    expect(r.kind === 'events' && r.events[0]).not.toHaveProperty('last4');
  });
  it('never guesses an amount or a date', () => {
    expect(wf(body({ amount: '$12.5' }))).toMatchObject({ kind: 'unparsed', reason: 'invalid_amount' });
    expect(wf(body({ amount: '$1.234.56' }))).toMatchObject({ kind: 'unparsed', reason: 'invalid_amount' });
    expect(wf(body({ date: '13/45/2026' }))).toMatchObject({ kind: 'unparsed', reason: 'invalid_date' });
  });
  it('returns unparsed for a changed layout and no_parser for other alerts (e.g. refunds)', () => {
    expect(wf('You made a purchase of $5.00')).toMatchObject({ kind: 'unparsed', reason: 'unrecognized_format' });
    expect(
      parse({ from: 'alerts@notify.wellsfargo.com', subject: 'A refund was credited to your account', text: '' }),
    ).toEqual({ kind: 'unparsed', reason: 'no_parser' });
  });
  it('strips only a trailing "in <place>, ST, COUNTRY"', () => {
    expect(stripWellsFargoLocation('STOP IN SHOP in Brooklyn, NY, USA')).toBe('STOP IN SHOP');
    expect(stripWellsFargoLocation('AMZN MKTP US')).toBe('AMZN MKTP US');
    expect(stripWellsFargoLocation('CAFE in town')).toBe('CAFE in town');
  });
});

describe('bofa-card', () => {
  const bofa = (amount: string, where = 'Where:\n\nSHOP -') =>
    parse({
      from: 'Bank of America <onlinebanking@ealerts.bankofamerica.com>',
      subject: 'Credit card transaction exceeds alert limit you set',
      html: `<p>Visa ending in 9999</p><p>Amount:</p><p>${amount}</p><p>Date:</p><p>November 3, 2026</p><p>${where.replace(/\n/g, '</p><p>')}</p>`,
    });
  it('reads label/value pairs from the HTML', () => {
    expect(bofa('$5.00')).toMatchObject({
      kind: 'events',
      events: [{ issuer: 'bofa', last4: '9999', amountCents: 500, merchantRaw: 'SHOP', date: '2026-11-03' }],
    });
  });
  it('rejects amounts without cents and changed layouts', () => {
    expect(bofa('$5')).toMatchObject({ kind: 'unparsed', reason: 'invalid_amount' });
    expect(bofa('$5.00', 'Merchant: SHOP')).toMatchObject({ kind: 'unparsed', reason: 'unrecognized_format' });
  });
});

describe('target-card-forwarded', () => {
  const target = (forwardDate?: string) =>
    parse({
      from: 'First Last <you@example.com>',
      subject: 'Fwd: Your Target Circle Card transaction exceeds $0.01',
      text: [
        '---------- Forwarded message ---------',
        'From: <TargetCard.Services@mycirclecard.target.com>',
        ...(forwardDate ? [`Date: ${forwardDate}`] : []),
        'Subject: Your Target Circle Card transaction exceeds $0.01',
        '',
        'For Target Circle Card ending in 9999',
        'A transaction of $12.34 at TARGET 0001 has been approved on',
        'your Target Circle™ Card.',
      ].join('\n'),
    });
  it('uses the original alert date from the forwarded header (late forward)', () => {
    expect(target('Mon, Nov 2, 2026 at 9:00 PM')).toMatchObject({
      kind: 'events',
      parserId: 'target-card-forwarded',
      events: [{ issuer: 'target', last4: '9999', amountCents: 1234, merchantRaw: 'TARGET 0001', date: '2026-11-02' }],
    });
  });
  it('an auto-forwarded alert (Target is the sender, no wrapper) uses its New York receive date (issue #13)', () => {
    expect(
      parse({
        from: 'Target Circle Card <TargetCard.Services@mycirclecard.target.com>',
        subject: 'Your Target Circle Card transaction exceeds $0.01',
        to: 'First Last <you@example.com>',
        text: 'For Target Circle Card ending in 9999\nA transaction of $12.34 at TARGET 0001 has been approved on',
      }),
    ).toMatchObject({
      kind: 'events',
      parserId: 'target-card-forwarded',
      // 22:30 New York on 11/20 (03:30 UTC on 11/21).
      events: [{ issuer: 'target', last4: '9999', amountCents: 1234, merchantRaw: 'TARGET 0001', date: '2026-11-20' }],
    });
  });
  it('never falls back to the forward date when the original date is missing or unreadable', () => {
    const invalid = { kind: 'unparsed', parserId: 'target-card-forwarded', reason: 'invalid_date' };
    expect(target()).toEqual(invalid);
    expect(target('24.10.2026, 00:24')).toEqual(invalid);
    // An explicit non-Eastern zone makes the calendar date unreliable near midnight.
    expect(target('November 2, 2026 at 9:15:32 PM PST')).toEqual(invalid);
    expect(target('November 2, 2026 at 9:15:32 PM EST')).toMatchObject({ events: [{ date: '2026-11-02' }] });
  });
});

describe('venmo', () => {
  const direct = (subject: string, text = '') => parse({ from: 'Venmo <venmo@venmo.com>', subject, text });
  const block = (dollars: string, cents: string, note: string) =>
    `X paid you $${dollars}.${cents}\n\nX paid you\n$\n${dollars}\n.${cents}\n\n${note}\nSee transaction\nTransaction details\nDate\nNov 21, 2026`;

  it('reads direction, counterparty, amount and note; the date is New York send time', () => {
    expect(direct('Pal Person paid you $1,250.00', block('1,250', '00', 'Rent $100 share'))).toEqual({
      kind: 'events',
      parserId: 'venmo',
      events: [
        {
          type: 'venmo_payment',
          direction: 'received',
          counterpartyName: 'Pal Person',
          amountCents: 125000,
          note: 'Rent $100 share',
          // Venmo's own "Date" line says Nov 21; it was 22:30 on Nov 20 in New York.
          date: '2026-11-20',
          envelope: { kind: 'direct', to: [] },
        },
      ],
    });
  });
  it('records the To addresses of a direct (auto-forwarded) copy', () => {
    const out = parse({
      from: 'Venmo <venmo@venmo.com>',
      to: '"Last, First" <Someone@Example.com>, other@example.com',
      subject: 'You paid Pal Person $8.00',
    });
    expect(out).toMatchObject({
      events: [{ envelope: { kind: 'direct', to: ['someone@example.com', 'other@example.com'] } }],
    });
  });
  it('handles "paid $N to your Venmo account" and "You paid"', () => {
    expect(direct('Pal paid $3.50 to your Venmo account. Leave it in Venmo or transfer it')).toMatchObject({
      events: [{ direction: 'received', counterpartyName: 'Pal', amountCents: 350, note: '' }],
    });
    expect(direct('You paid Pal Person $8.00')).toMatchObject({
      events: [{ direction: 'paid', counterpartyName: 'Pal Person', amountCents: 800 }],
    });
  });
  it('ignores requests and statements', () => {
    expect(direct('Pal requests $13.00')).toEqual({ kind: 'ignored', parserId: 'venmo', reason: 'venmo_request' });
    expect(direct('Your March 2026 transaction history')).toEqual({
      kind: 'ignored',
      parserId: 'venmo',
      reason: 'venmo_statement',
    });
  });
  it('refuses when the subject and body amounts disagree, and for unknown subjects', () => {
    expect(direct('Pal paid you $12.00', block('21', '00', 'x'))).toMatchObject({
      kind: 'unparsed',
      reason: 'invalid_amount',
    });
    expect(direct("You completed Pal's request for $5.00")).toEqual({
      kind: 'unparsed',
      parserId: 'venmo',
      reason: 'unrecognized_format',
    });
    expect(direct('Pal paid you $5')).toMatchObject({ kind: 'unparsed', reason: 'unrecognized_format' });
  });
  it('extracts notes across lines and skips image placeholders', () => {
    expect(venmoNote('$\n4450\n.\n00\n\n[image: x]\nline one\nline two\n\nSee transaction')).toEqual({
      bodyCents: 445000,
      note: 'line one line two',
    });
    expect(venmoNote('no amount block')).toEqual({ note: '' });
  });
  it('refuses when the note has no end marker or is implausibly long (never reads the footer as the note)', () => {
    const footer = 'X paid you $5.00\n$\n5\n.00\nPizza\nView payment\nLegal footer line\nCall 1-855-000-0000';
    expect(venmoNote(footer)).toEqual({ bodyCents: 500, note: undefined });
    expect(direct('Pal paid you $5.00', footer)).toMatchObject({ kind: 'unparsed', reason: 'unrecognized_format' });
    expect(venmoNote(`$\n5\n.00\n${'word '.repeat(80)}\nSee transaction`).note).toBeUndefined();
  });
  it('returns invalid_date for a forward whose original date is unreadable', () => {
    const fwd = parse({
      from: 'First Last <you@example.com>',
      subject: 'Fwd: Pal paid you $5.00',
      text: '---------- Forwarded message ---------\nFrom: Venmo <venmo@venmo.com>\nDate: 24.10.2026, 00:24\nSubject: Pal paid you $5.00\n\nhi',
    });
    expect(fwd).toEqual({ kind: 'unparsed', parserId: 'venmo', reason: 'invalid_date' });
  });
});
