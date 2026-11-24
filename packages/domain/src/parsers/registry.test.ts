import type { DecodedMessage } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { buildParserRegistry, parseMessage, parseView } from './registry.js';
import type { EmailParser, MessageView } from './types.js';

const ctx = { selfEmails: ['You@example.com'], calcioSubject: /^\s*calcio update\s*$/i };
const registry = buildParserRegistry(ctx);

// 2026-11-11 03:30 UTC = 2026-11-10 22:30 in New York.
const calcio: DecodedMessage = {
  id: 'c1',
  internalDate: Date.UTC(2026, 10, 11, 3, 30),
  from: 'First Last <you@example.com>',
  subject: ' Calcio Update ',
  text: 'Today, 45 minutes, rangers match, tied 1-1\n',
};

describe('parseMessage', () => {
  it('parses a calcio update with the New York send date', () => {
    expect(parseMessage(calcio, registry)).toEqual({
      kind: 'events',
      parserId: 'calcio-update',
      events: [
        {
          type: 'calcio_log',
          text: 'Today, 45 minutes, rangers match, tied 1-1',
          sentAt: '2026-11-11T03:30:00.000Z',
          sentDate: '2026-11-10',
        },
      ],
    });
  });

  it('does not treat calcio-like subjects from others, or forwards, as calcio', () => {
    expect(parseMessage({ ...calcio, from: 'someone@example.com' }, registry)).toEqual({
      kind: 'unparsed',
      reason: 'no_parser',
    });
    expect(parseMessage({ ...calcio, subject: 'calcio update tomorrow' }, registry).kind).toBe('unparsed');
    const forward = {
      ...calcio,
      subject: 'Fwd: calcio update',
      text: '---------- Forwarded message ---------\nFrom: Pal <pal@example.com>\nSubject: calcio update\n\nhi',
    };
    expect(parseMessage(forward, registry)).toEqual({ kind: 'unparsed', reason: 'no_parser' });
  });

  it('returns unparsed for an empty calcio body', () => {
    expect(parseMessage({ ...calcio, text: '  ' }, registry)).toEqual({
      kind: 'unparsed',
      parserId: 'calcio-update',
      reason: 'unrecognized_format',
    });
  });
});

describe('parseView', () => {
  const view: MessageView = {
    id: 'v',
    internalDate: 0,
    envelopeFrom: 'x@example.com',
    envelopeTo: [],
    forwarded: false,
    from: 'x@example.com',
    subject: 's',
    text: 't',
  };
  const always = (parse: EmailParser['parse'], id = 'test-parser'): EmailParser => ({ id, matches: () => true, parse });

  it('uses the first matching parser', () => {
    const r = parseView(view, [
      { id: 'never', matches: () => false, parse: () => ({ kind: 'ignored', reason: 'venmo_request' }) },
      always(() => ({ kind: 'ignored', reason: 'venmo_statement' }), 'first'),
      always(() => ({ kind: 'ignored', reason: 'venmo_request' }), 'second'),
    ]);
    expect(r).toEqual({ kind: 'ignored', parserId: 'first', reason: 'venmo_statement' });
  });

  it('turns a throwing parser or matcher into unparsed, never an exception', () => {
    const boom = () => {
      throw new Error('format drift');
    };
    expect(parseView(view, [always(boom)])).toEqual({
      kind: 'unparsed',
      parserId: 'test-parser',
      reason: 'parser_error',
    });
    expect(parseView(view, [{ id: 'bad-match', matches: boom, parse: boom }])).toEqual({
      kind: 'unparsed',
      reason: 'no_parser',
    });
  });

  it('rejects invalid events from a buggy parser', () => {
    const bad = always(() => ({
      kind: 'events',
      events: [{ type: 'card_purchase', issuer: 'bofa', amountCents: 12.5, merchantRaw: 'X', date: '2026-11-10' }],
    }));
    expect(parseView(view, [bad])).toEqual({ kind: 'unparsed', parserId: 'test-parser', reason: 'parser_error' });
  });
});
