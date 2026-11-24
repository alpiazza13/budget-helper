/**
 * `venmo`: Venmo notifications, sent directly (auto-forwarded: partner's account, per VENMO_DIRECT_OWNER, unless the
 * `To:` is one of the owner's addresses) or forwarded by the owner. The envelope records which, for routing.
 *
 * Direction, counterparty and amount come from the subject (the most stable part of the email); the amount is
 * cross-checked against the body when the body shows it. The note is the text between the amount and "See
 * transaction". Requests and monthly statements are `ignored`.
 *
 * Date: the New York date the notification was sent (for a forward, the original's). Venmo's own "Date" line is not
 * used: it can be a day behind New York for late-evening payments (a payment sent at 00:24 New York time showed the
 * previous day), which would put the row on the wrong day.
 */
import type { Envelope } from '@budget-helper/contracts';
import { AMOUNT, amountCents, sentDate } from './helpers.js';
import type { EmailParser, MessageView, ParserOutput } from './types.js';

const NAME = String.raw`(.+?)`;
const PAID = new RegExp(`^You paid ${NAME} (${AMOUNT})$`, 'i');
const PAID_YOU = new RegExp(`^${NAME} paid you (${AMOUNT})$`, 'i');
const PAID_TO_ACCOUNT = new RegExp(`^${NAME} paid (${AMOUNT}) to your Venmo account\\b`, 'i');
const REQUEST = new RegExp(`^${NAME} requests (${AMOUNT})$`, 'i');
const STATEMENT = /^Your [A-Za-z]+ \d{4} transaction history$/i;

/** The big amount block in the body: `$` / `4450` / `.` / `00` on separate lines (or `.00` together). */
const BODY_AMOUNT = /^\$\s*\n\s*(\d[\d,]*)\s*\n\s*\.\s*\n?\s*(\d{2})\s*$/m;
/** Lines that end the note. */
const NOTE_END = /^(?:See transaction|See Request|Money credited|Transaction details)/i;

/** Venmo notes are short; anything longer means we've run past the note into the footer. */
const MAX_NOTE_LENGTH = 300;

/**
 * The note: the non-empty lines after the amount block up to "See transaction", joined with spaces.
 * `note` is `undefined` when the amount block is there but no end marker follows, or the "note" is implausibly long:
 * the layout changed, and the rest of the email must never become the note (it goes to the AI and the sheet).
 */
export function venmoNote(text: string): { bodyCents?: number; note: string | undefined } {
  const m = BODY_AMOUNT.exec(text);
  if (!m) return { note: '' };
  const bodyCents = amountCents(`$${m[1] ?? ''}.${m[2] ?? ''}`);
  const lines: string[] = [];
  let ended = false;
  for (const raw of text.slice(m.index + m[0].length).split('\n')) {
    const line = raw.trim();
    if (NOTE_END.test(line)) {
      ended = true;
      break;
    }
    if (/^\[image:/i.test(line)) continue;
    if (line !== '') lines.push(line);
  }
  const joined = lines.join(' ');
  const note = ended && joined.length <= MAX_NOTE_LENGTH ? joined : undefined;
  return bodyCents === undefined ? { note } : { bodyCents, note };
}

const envelopeOf = (v: MessageView): Envelope =>
  v.forwarded ? { kind: 'forwarded', by: v.envelopeFrom } : { kind: 'direct', to: v.envelopeTo };

function payment(v: MessageView, direction: 'paid' | 'received', name: string, amountText: string): ParserOutput {
  const cents = amountCents(amountText);
  if (cents === undefined) return { kind: 'unparsed', reason: 'invalid_amount' };
  const { bodyCents, note } = venmoNote(v.text);
  // The subject and the body disagreeing means a layout we don't understand: never pick one.
  if (bodyCents !== undefined && bodyCents !== cents) return { kind: 'unparsed', reason: 'invalid_amount' };
  if (note === undefined) return { kind: 'unparsed', reason: 'unrecognized_format' };
  const counterpartyName = name.replace(/\s+/g, ' ').trim();
  if (counterpartyName === '') return { kind: 'unparsed', reason: 'unrecognized_format' };
  const date = sentDate(v);
  if (!date) return { kind: 'unparsed', reason: 'invalid_date' };
  return {
    kind: 'events',
    events: [
      {
        type: 'venmo_payment',
        direction,
        counterpartyName,
        amountCents: cents,
        note,
        date,
        envelope: envelopeOf(v),
      },
    ],
  };
}

export const venmoParser: EmailParser = {
  id: 'venmo',
  matches: (v) => v.from === 'venmo@venmo.com',
  parse: (v) => {
    const subject = v.subject.replace(/\s+/g, ' ').trim();
    if (STATEMENT.test(subject)) return { kind: 'ignored', reason: 'venmo_statement' };
    if (REQUEST.test(subject)) return { kind: 'ignored', reason: 'venmo_request' };
    let m = PAID.exec(subject);
    if (m?.[1] && m[2]) return payment(v, 'paid', m[1], m[2]);
    m = PAID_YOU.exec(subject) ?? PAID_TO_ACCOUNT.exec(subject);
    if (m?.[1] && m[2]) return payment(v, 'received', m[1], m[2]);
    return { kind: 'unparsed', reason: 'unrecognized_format' };
  },
};
