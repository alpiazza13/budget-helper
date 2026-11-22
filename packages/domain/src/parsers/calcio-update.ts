/**
 * `calcio-update`: a free-text log the owner emails to the inbox (DESIGN §9). Detection + raw text only; the fields
 * (date, duration, team, notes) are extracted later by the AI, relative to the send time in New York.
 */
import { localDateOf } from '../dates.js';
import type { EmailParser, ParserContext } from './types.js';

export function calcioUpdateParser(ctx: ParserContext): EmailParser {
  const self = new Set(ctx.selfEmails.map((e) => e.trim().toLowerCase()));
  // Never reuse a stateful (global/sticky) regex across calls.
  const subject = new RegExp(ctx.calcioSubject.source, ctx.calcioSubject.flags.replace(/[gy]/g, ''));
  return {
    id: 'calcio-update',
    matches: (view) => !view.forwarded && self.has(view.envelopeFrom) && subject.test(view.subject),
    parse: (view) => {
      const text = view.text.trim();
      if (text === '') return { kind: 'unparsed', reason: 'unrecognized_format' };
      return {
        kind: 'events',
        events: [
          {
            type: 'calcio_log',
            text,
            sentAt: new Date(view.internalDate).toISOString(),
            sentDate: localDateOf(view.internalDate),
          },
        ],
      };
    },
  };
}
