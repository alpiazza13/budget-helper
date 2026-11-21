/**
 * Merchant normalization: the exact-match key for merchant memory (`merchant#<normalized>`, DESIGN §12).
 * The same merchant should normalize the same way across card alerts, whatever the processor prefix, store
 * number or reference suffix. It is a lookup key, not a display name.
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

/** A reference token: letters and digits mixed, at least 4 characters (e.g. `2k4ab12`, `ab12cd3ef`). */
const isReference = (token: string) => token.length >= 4 && /\d/.test(token) && /[a-z]/.test(token);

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
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' '); // remaining punctuation (incl. `*`) → space

  const tokens = s.split(' ').filter((t) => t !== '' && !isReference(t));
  // Trailing all-digit tokens are store or terminal numbers (`walgreens 01234`).
  while (tokens.length > 1 && /^\d+$/.test(tokens.at(-1) ?? '')) tokens.pop();
  return tokens.join(' ');
}
