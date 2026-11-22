/** `wellsfargo-card`: Wells Fargo credit card purchase alerts (docs/PARSERS.md). */
import { AMOUNT, amountCents, labelValue, oneLine, slashDate, trimMerchant } from './helpers.js';
import type { EmailParser } from './types.js';

/**
 * Wells Fargo puts the location after the merchant: `APPLE.COM/BILL in 866-712-7753, CA, USA`,
 * `LSU Brooklyn Music Kit in Brooklyn, NY, USA`. Strip ` in <city or phone>, <ST>, <COUNTRY>` (lowercase `in`, last
 * occurrence), keeping the merchant as is when the pattern doesn't fit.
 */
export function stripWellsFargoLocation(merchant: string): string {
  const m = /^(.*\S)\s+in\s+[^,]*,\s*[A-Z]{2},\s*[A-Z]{2,3}$/.exec(merchant.trim());
  return trimMerchant(m?.[1] ?? merchant);
}

export const wellsFargoCardParser: EmailParser = {
  id: 'wellsfargo-card',
  matches: (v) => v.from === 'alerts@notify.wellsfargo.com' && /^you made a purchase\b/i.test(v.subject),
  parse: (v) => {
    const flat = oneLine(v.text);
    const amount = new RegExp(`You made a purchase of (${AMOUNT})(?![\\d.,])`, 'i').exec(flat)?.[1];
    const merchant = labelValue(v.text, 'Merchant');
    const dateText = labelValue(v.text, 'Date');
    if (!merchant || !dateText) return { kind: 'unparsed', reason: 'unrecognized_format' };
    const cents = amountCents(amount);
    if (cents === undefined) return { kind: 'unparsed', reason: 'invalid_amount' };
    const date = slashDate(dateText);
    if (!date) return { kind: 'unparsed', reason: 'invalid_date' };
    const last4 = /credit card \.{2,}\s?(\d{4})\b/i.exec(flat)?.[1];
    const merchantRaw = stripWellsFargoLocation(merchant);
    if (merchantRaw === '') return { kind: 'unparsed', reason: 'unrecognized_format' };
    return {
      kind: 'events',
      events: [
        {
          type: 'card_purchase',
          issuer: 'wellsfargo',
          ...(last4 ? { last4 } : {}),
          amountCents: cents,
          merchantRaw,
          date,
        },
      ],
    };
  },
};
