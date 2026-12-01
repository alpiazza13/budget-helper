import { AMOUNT, amountCents, oneLine, sentDate, trimMerchant } from './helpers.js';
import type { EmailParser } from './types.js';

/**
 * Target Circle Card alerts arrive auto-forwarded from the owner's mailbox (issue #13; earlier, forwarded by hand, which
 * is still unwrapped to the same sender). The body has no transaction date, so the date is when the original alert was
 * sent, in New York: the forwarded header for a manual forward, the receive time for an auto-forward.
 */
export const targetCardParser: EmailParser = {
  id: 'target-card-forwarded',
  matches: (v) =>
    /^targetcard\.services@(?:[a-z0-9-]+\.)*target\.com$/.test(v.from) &&
    /target circle card transaction/i.test(v.subject),
  parse: (v) => {
    const flat = oneLine(v.text.replace(/\*/g, ''));
    const m = new RegExp(`A transaction of (${AMOUNT}) at (.+?) has been approved`, 'i').exec(flat);
    if (!m?.[2]) return { kind: 'unparsed', reason: 'unrecognized_format' };
    const cents = amountCents(m[1]);
    if (cents === undefined) return { kind: 'unparsed', reason: 'invalid_amount' };
    const merchantRaw = trimMerchant(m[2]);
    if (merchantRaw === '') return { kind: 'unparsed', reason: 'unrecognized_format' };
    const date = sentDate(v);
    if (!date) return { kind: 'unparsed', reason: 'invalid_date' };
    const last4 = /\bending in (\d{4})\b/i.exec(flat)?.[1];
    return {
      kind: 'events',
      events: [
        {
          type: 'card_purchase',
          issuer: 'target',
          ...(last4 ? { last4 } : {}),
          amountCents: cents,
          merchantRaw,
          date,
        },
      ],
    };
  },
};
