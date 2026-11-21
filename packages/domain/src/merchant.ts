/**
 * Merchant normalization: the exact-match key for merchant memory (`merchant#<normalized>`, DESIGN §12).
 * The same merchant should normalize the same way across card alerts, whatever the processor prefix, store
 * number or reference suffix. It is a lookup key, not a display name. When unsure, keep a token: a missed
 * memory hit is cheaper than two different merchants sharing a key.
 */

/**
 * Payment-processor / aggregator prefixes written before a `*`, e.g. `SQ *BLUE BOTTLE`, `TST* JOE'S`.
 * Only stripped when followed by `*`, so a merchant whose name merely starts with these letters is untouched.
 */
const PROCESSOR_PREFIXES = [
  'sq', // Square
  'tst', // Toast
  'sp', // Shopify
  'pp', // PayPal
  'paypal',
  'dd', // DoorDash
  'in', // Intuit
  'py', // PayPal/Braintree
  'bt', // Braintree
  'cke', // Clover
  'clv', // Clover
  'fs', // FastSpring
  'gglpay', // Google Pay
  'sqsp', // Squarespace
  'wpy', // WePay
  'pos',
];
const PREFIX_RE = new RegExp(`^(?:${PROCESSOR_PREFIXES.join('|')})\\s*\\*\\s*`);

/** Store-number markers: `#123`, `no. 123`, `store 123`, `str 123`, `unit 123` (and anything after them). */
const STORE_NUMBER_RE = /\s*(?:#|\bno\.?\s*|\bstore\s+|\bstr\s+|\bunit\s+)\d+.*$/;

const digitCount = (token: string) => token.replace(/\D/g, '').length;
const hasDigit = (token: string) => /\d/.test(token);

/**
 * A trailing store/terminal number or reference code: 3+ digits, all digits or mixed with letters
 * (`01234`, `f12345`). Short numbers stay: they are usually part of the name (`Forever 21`, `Studio 54`).
 */
const isTrailingCode = (token: string) => digitCount(token) >= 3;

const words = (text: string) =>
  text
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t !== '');

export function normalizeMerchant(raw: string): string {
  let s = raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '') // accents: café → cafe
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  // Processor prefixes may stack (`PAYPAL *SQ *SHOP`).
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s.replace(PREFIX_RE, '');
  }

  s = s
    .replace(/^www\./, '')
    .replace(/\.(?:com|net|org|co)\b/g, '') // amazon.com → amazon
    .replace(STORE_NUMBER_RE, '')
    .replace(/['’`]/g, '') // joe's → joes
    .replace(/&/g, ' and ');

  // Text after a `*` is a suffix: keep its words (`UBER *EATS`), drop its codes (`AMAZON*AB12CD3`).
  const [main = '', ...suffixes] = s.split('*');
  const tokens = [...words(main), ...suffixes.flatMap(words).filter((t) => !hasDigit(t))];

  // Trailing store numbers / reference codes, but never the first word (`7ELEVEN 12345` → `7eleven`).
  while (tokens.length > 1 && isTrailingCode(tokens.at(-1) ?? '')) tokens.pop();
  return tokens.join(' ');
}
