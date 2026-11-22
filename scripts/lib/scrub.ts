/**
 * Fixture scrubbing (docs/PARSERS.md "Fixtures"). Pure: no I/O. Replaces private values from `.env` and other
 * identifying content in DECODED email text with placeholders, and checks the result for survivors.
 * Nothing here ever returns or prints a private value: `findSurvivors` reports rule names only.
 */

export interface ScrubTerm {
  term: string;
  replacement: string;
}

export interface ScrubConfig {
  /** Full names as configured (SELF_NAMES / PARTNER_NAMES). */
  selfNames: string[];
  partnerNames: string[];
  selfEmails: string[];
  inboxEmails: string[];
  /** Email domains kept as-is (senders the parsers match on). Subdomains are kept too. */
  keepDomains: string[];
  /** Card last-4s from CARD_ROUTES, in a stable order; the i-th becomes the i-th placeholder. */
  last4s: string[];
  /** Exact private values (partner tab title, spreadsheet IDs, credentials). */
  literals: string[];
  /** Owner-supplied extra terms (`fixtures-raw/scrub-terms.txt`), e.g. friends' names. */
  extraTerms: ScrubTerm[];
}

export const PLACEHOLDER = {
  selfFull: 'First Last',
  selfFirst: 'First',
  selfOther: 'Last',
  partnerFull: 'Partner Name',
  partnerFirst: 'Partner',
  partnerOther: 'Name',
  selfEmail: 'you@example.com',
  inboxEmail: 'budget-inbox@example.com',
  otherEmail: 'someone@example.com',
  url: 'https://scrubbed.example/',
  literal: 'scrubbed',
  extraTerm: 'Friend',
  unknownCard: '9999',
  greeting: 'Customer',
  handle: '@venmo-user',
} as const;

/** Placeholder digits for configured cards: 1111, 2222, … 8888 (then 8888 again). */
export function cardPlaceholder(index: number): string {
  return String(Math.min(index + 1, 8)).repeat(4);
}

/** Domains always kept besides those of INGEST_SENDERS: Target alerts arrive forwarded (DESIGN §4.2). */
const EXTRA_KEEP_DOMAINS = ['target.com', 'example.com'];

const WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
]);

const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

/** Lines `term` or `term => replacement`; `#` starts a comment line. */
export function parseScrubTerms(text: string): ScrubTerm[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'))
    .map((l) => {
      const [term = '', replacement] = l.split('=>').map((s) => s.trim());
      return { term, replacement: replacement ?? PLACEHOLDER.extraTerm };
    })
    .filter((t) => t.term.length >= 2);
}

export function scrubConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  extraTermsText = '',
): ScrubConfig {
  const last4s: string[] = [];
  if (env.CARD_ROUTES?.trim()) {
    let routes: unknown;
    try {
      routes = JSON.parse(env.CARD_ROUTES);
    } catch {
      throw new Error('CARD_ROUTES is not valid JSON (run `pnpm config:check`).');
    }
    if (routes && typeof routes === 'object') {
      for (const key of Object.keys(routes).sort()) {
        const m = /:(\d{4})$/.exec(key);
        if (m?.[1] && !last4s.includes(m[1])) last4s.push(m[1]);
      }
    }
  }
  // A webmail domain is never kept, even if a sender there is allowlisted: it would keep every personal address there.
  const senderDomains = splitList(env.INGEST_SENDERS)
    .map((a) => a.split('@')[1]?.toLowerCase() ?? '')
    .filter((d) => d.length > 0 && !WEBMAIL_DOMAINS.has(d));
  const literalKeys = Object.keys(env).filter(
    (k) =>
      k.startsWith('BUDGET_SPREADSHEET_ID') ||
      [
        'TAB_PARTNER_SPENDING_TITLE',
        'GMAIL_OAUTH_CLIENT_SECRET',
        'GMAIL_REFRESH_TOKEN',
        'LOGIN_OAUTH_CLIENT_SECRET',
        'SESSION_JWT_SECRET',
      ].includes(k),
  );
  return {
    selfNames: splitList(env.SELF_NAMES),
    partnerNames: splitList(env.PARTNER_NAMES),
    selfEmails: splitList(env.SELF_EMAILS).map((e) => e.toLowerCase()),
    inboxEmails: splitList(env.GMAIL_ACCOUNT).map((e) => e.toLowerCase()),
    keepDomains: [...new Set([...senderDomains, ...EXTRA_KEEP_DOMAINS])],
    last4s,
    literals: literalKeys.map((k) => env[k]?.trim() ?? '').filter((v) => v.length >= 3),
    extraTerms: parseScrubTerms(extraTermsText),
  };
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/** Strip accents: `José` → `Jose`. */
const stripMarks = (s: string) => s.normalize('NFD').replace(/\p{M}+/gu, '');

/**
 * Regex source for a term: whitespace-flexible, both apostrophe styles, and each accented letter also matches
 * its unaccented form (`José` matches `Jose`).
 */
function termSource(term: string): string {
  // Code points (not grapheme clusters) are what we want: each accented letter is handled on its own.
  return Array.from(term.trim())
    .map((ch) => {
      if (/\s/.test(ch)) return '\\s+';
      if (ch === "'" || ch === '’') return "['’]";
      const base = stripMarks(ch);
      if (base !== ch && base.length > 0) return `(?:${escapeRegex(ch)}|${escapeRegex(base)})`;
      return escapeRegex(ch);
    })
    .join('')
    .replace(/(?:\\s\+)+/g, '\\s+');
}

const WORD_START = '(?<![\\p{L}\\p{N}_])';
const WORD_END = '(?![\\p{L}\\p{N}_])';

function wordRegex(term: string): RegExp {
  return new RegExp(`${WORD_START}${termSource(term)}${WORD_END}`, 'giu');
}

/**
 * A configured last-4 standing alone, but not as part of a date (`11/10/2026`), an amount (`$2,026.00`, `2026.50`)
 * or a longer number. `...1234` and `ending in 1234.` still match.
 */
function last4Regex(digits: string): RegExp {
  return new RegExp(`(?<![\\d$/])(?<!\\d[.,])${digits}(?!\\d|[.,/]\\d)`, 'g');
}

/**
 * Masked card numbers in common alert wording, for cards whose digits the scrubber doesn't know (wildcard routes such
 * as `bofa:*`): `...1234`, `…1234`, `ending 1234`, `ending in 1234`, `xx1234`, `**1234`, `card 1234`, `card #1234`,
 * `acct x1234`, `account number 1234`, `card - 1234`.
 */
const MASKED_CARD =
  /((?:\.{2,}|…|\bending(?:\s+in)?\s*|\bx{2,}|\*{2,}|\b(?:card|acct|account)\s*(?:no\.?|number|#|x|-)?\s*)\s?)(\d{4})(?!\d)/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>()]+/gi;
/** Links written without a scheme: `www.…`, and Venmo profile paths (`venmo.com/u/Some-Name`), which carry names. */
const BARE_URL = /\b(?:www\.[^\s"'<>()]+|venmo\.com\/[^\s"'<>()]+)/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const LONG_DIGITS = /(?<!\d)\d{8,}(?!\d)/g;
/** UUID-shaped tracking IDs (e.g. alert footers). */
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** Alphanumeric transaction IDs after a "Transaction ID" label (possibly with tags in between). */
const TRANSACTION_ID = /(\btransaction id\b(?:\s|<[^>]*>|&nbsp;)*)([a-z0-9]{8,})\b/gi;
/**
 * Greeting names the config may not know (a bank can use a longer legal form of a first name): `Hello NAME,`,
 * `Dear Jane Q Smith,`. One to three capitalized words on the same line, followed by `,` or `!`.
 */
const GREETING =
  /\b(Hello|Hi|Hey|Dear)([ \t]+)([\p{Lu}][\p{L}'’.-]*(?:[ \t]+[\p{Lu}][\p{L}'’.-]*){0,2})(?=[ \t]*[,!])/gu;
/** Payment-app usernames (`@someone`): not CSS at-rules, not the domain part of an address. */
const CSS_AT_RULES =
  'media|font-face|import|supports|keyframes|-webkit-keyframes|page|charset|namespace|layer|container';
const HANDLE = new RegExp(`(?<![\\w.@-])@(?!(?:${CSS_AT_RULES})\\b)(?=[\\w-]*[a-z])[\\w-]{3,}`, 'gi');
/** Names that are already placeholders (built-in, or replacements from scrub-terms.txt): left alone in greetings. */
function placeholderNames(cfg: ScrubConfig): Set<string> {
  return new Set(
    [
      PLACEHOLDER.selfFull,
      PLACEHOLDER.selfFirst,
      PLACEHOLDER.partnerFull,
      PLACEHOLDER.partnerFirst,
      PLACEHOLDER.extraTerm,
      PLACEHOLDER.greeting,
      ...cfg.extraTerms.map((t) => t.replacement),
    ].map((w) => w.toLowerCase()),
  );
}

interface NameRule {
  term: string;
  replacement: string;
}

/** Full names first, then each individual name (length ≥ 2), partner before self, each term once. */
function nameRules(cfg: ScrubConfig): NameRule[] {
  const rules: NameRule[] = [];
  const seen = new Set<string>();
  const add = (term: string, replacement: string) => {
    const key = stripMarks(term).toLowerCase().replace(/\s+/g, ' ').trim();
    if (key.length < 2 || seen.has(key)) return;
    seen.add(key);
    rules.push({ term, replacement });
  };
  const byLength = (names: string[]) => [...names].sort((a, b) => b.length - a.length);
  for (const n of byLength(cfg.partnerNames)) add(n, PLACEHOLDER.partnerFull);
  for (const n of byLength(cfg.selfNames)) add(n, PLACEHOLDER.selfFull);
  for (const n of cfg.partnerNames) {
    n.trim()
      .split(/\s+/)
      .forEach((part, i) => {
        add(part, i === 0 ? PLACEHOLDER.partnerFirst : PLACEHOLDER.partnerOther);
      });
  }
  for (const n of cfg.selfNames) {
    n.trim()
      .split(/\s+/)
      .forEach((part, i) => {
        add(part, i === 0 ? PLACEHOLDER.selfFirst : PLACEHOLDER.selfOther);
      });
  }
  return rules;
}

function keepAddress(address: string, cfg: ScrubConfig): boolean {
  const domain = address.split('@')[1]?.toLowerCase() ?? '';
  return cfg.keepDomains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/** Replace every private or identifying value in `text`. Idempotent on its own output. */
export function scrubText(text: string, cfg: ScrubConfig): string {
  let out = text;
  for (const t of [...cfg.extraTerms].sort((a, b) => b.term.length - a.term.length)) {
    out = out.replace(wordRegex(t.term), t.replacement);
  }
  out = out.replace(URL_RE, PLACEHOLDER.url);
  out = out.replace(BARE_URL, PLACEHOLDER.url);
  out = out.replace(EMAIL_RE, (address) => {
    const lower = address.toLowerCase();
    if (cfg.selfEmails.includes(lower)) return PLACEHOLDER.selfEmail;
    if (cfg.inboxEmails.includes(lower)) return PLACEHOLDER.inboxEmail;
    return keepAddress(lower, cfg) ? address : PLACEHOLDER.otherEmail;
  });
  for (const literal of cfg.literals) {
    out = out.replace(new RegExp(escapeRegex(literal), 'gi'), PLACEHOLDER.literal);
  }
  for (const rule of nameRules(cfg)) out = out.replace(wordRegex(rule.term), rule.replacement);
  const known = placeholderNames(cfg);
  out = out.replace(GREETING, (m, hello: string, space: string, name: string) =>
    known.has(name.replace(/\s+/g, ' ').toLowerCase()) ? m : `${hello}${space}${PLACEHOLDER.greeting}`,
  );
  out = out.replace(HANDLE, (h) => (h.toLowerCase() === PLACEHOLDER.handle ? h : PLACEHOLDER.handle));
  out = out.replace(UUID_RE, (u) => u.replace(/[0-9a-f]/gi, '0'));
  out = out.replace(TRANSACTION_ID, (_m, label: string, id: string) => `${label}${'0'.repeat(id.length)}`);
  cfg.last4s.forEach((digits, i) => {
    out = out.replace(last4Regex(digits), cardPlaceholder(i));
  });
  const placeholders = new Set(cfg.last4s.map((_, i) => cardPlaceholder(i)));
  out = out.replace(MASKED_CARD, (_m, prefix: string, digits: string) =>
    placeholders.has(digits) ? `${prefix}${digits}` : `${prefix}${PLACEHOLDER.unknownCard}`,
  );
  out = out.replace(LONG_DIGITS, (d) => '0'.repeat(d.length));
  return out;
}

const NAMED_ACCENT = /&([a-zA-Z])(?:acute|grave|uml|circ|tilde|cedil|ring|slash);/g;

/** Text as a reader sees it, for the survivor check: HTML entities decoded, accents stripped, lowercase. */
function normalizeForCheck(text: string): string {
  const decoded = text
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(NAMED_ACCENT, '$1')
    .replace(/&(?:amp|apos|#39);/g, (m) => (m === '&amp;' ? '&' : "'"))
    .replace(/&nbsp;/g, ' ');
  return stripMarks(decoded).toLowerCase();
}

/**
 * Rule names whose values still appear in `text` (after decoding entities and stripping accents). Empty when clean.
 * Never returns the values themselves.
 */
export function findSurvivors(text: string, cfg: ScrubConfig): string[] {
  const t = normalizeForCheck(text);
  const found = new Set<string>();
  const hasWord = (term: string) => wordRegex(stripMarks(term).toLowerCase()).test(t);
  for (const n of cfg.partnerNames) {
    if (hasWord(n) || n.split(/\s+/).some((p) => p.length >= 3 && hasWord(p))) found.add('partner-name');
  }
  for (const n of cfg.selfNames) {
    if (hasWord(n) || n.split(/\s+/).some((p) => p.length >= 3 && hasWord(p))) found.add('self-name');
  }
  for (const e of [...cfg.selfEmails, ...cfg.inboxEmails]) if (t.includes(e)) found.add('private-email');
  for (const l of cfg.literals) if (t.includes(stripMarks(l).toLowerCase())) found.add('private-value');
  for (const d of cfg.last4s) if (last4Regex(d).test(t)) found.add('card-last4');
  for (const x of cfg.extraTerms) if (hasWord(x.term)) found.add('scrub-terms');
  const handles = (t.match(HANDLE) ?? []).filter((h) => h !== PLACEHOLDER.handle);
  if (handles.length > 0) found.add('handle');
  if ([...t.matchAll(TRANSACTION_ID)].some((m) => /[1-9a-z]/.test(m[2] ?? ''))) found.add('transaction-id');
  const allowedCards = new Set([...cfg.last4s.map((_, i) => cardPlaceholder(i)), PLACEHOLDER.unknownCard]);
  if ([...t.matchAll(MASKED_CARD)].some((m) => !allowedCards.has(m[2] ?? ''))) found.add('card-number');
  if (new RegExp(BARE_URL.source, 'i').test(t)) found.add('url');
  // Runs the scrubber zeroed out are fine; any other run of 8+ digits is not.
  if ((t.match(LONG_DIGITS) ?? []).some((run) => /[1-9]/.test(run))) found.add('long-digit-run');
  return [...found].sort();
}
