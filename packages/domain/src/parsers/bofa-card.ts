/** `bofa-card`: Bank of America credit card alerts (partner's card, routed via `bofa:*`). */
import { AMOUNT, amountCents, labelValue, longDate, oneLine, trimMerchant } from './helpers.js';
import type { EmailParser } from './types.js';

export const bofaCardParser: EmailParser = {
  id: 'bofa-card',
  matches: (v) =>
    v.from === 'onlinebanking@ealerts.bankofamerica.com' && /^credit card transaction exceeds\b/i.test(v.subject),
  parse: (v) => {
    const amountText = labelValue(v.text, 'Amount');
    const dateText = labelValue(v.text, 'Date');
    const where = labelValue(v.text, 'Where');
    if (amountText === undefined || !dateText || !where) return { kind: 'unparsed', reason: 'unrecognized_format' };
    const cents = new RegExp(`^(?:${AMOUNT})$`).test(amountText) ? amountCents(amountText) : undefined;
    if (cents === undefined) return { kind: 'unparsed', reason: 'invalid_amount' };
    const date = longDate(dateText);
    if (!date) return { kind: 'unparsed', reason: 'invalid_date' };
    const merchantRaw = trimMerchant(where);
    if (merchantRaw === '') return { kind: 'unparsed', reason: 'unrecognized_format' };
    const last4 = /\bending in (\d{4})\b/i.exec(oneLine(v.text))?.[1];
    return {
      kind: 'events',
      events: [
        { type: 'card_purchase', issuer: 'bofa', ...(last4 ? { last4 } : {}), amountCents: cents, merchantRaw, date },
      ],
    };
  },
};
