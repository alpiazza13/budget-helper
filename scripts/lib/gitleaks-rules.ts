/**
 * Build a private gitleaks config (extends the default ruleset) from private values (ADR-0009).
 * Pure: no I/O. The generated TOML contains the private values, so it is gitignored and must never be printed.
 */
import { PRIVATE_KEYS, SECRET_KEYS } from '@budget-helper/adapters';
import { parseMfaOwesHeaders } from '@budget-helper/contracts';

export type TermKind =
  /** whole-word match (Unicode-aware), whitespace-flexible: person names */
  | 'name'
  /** exact substring, case-insensitive: emails, IDs, tab titles, secrets */
  | 'literal'
  /** 4 digits not adjacent to other digits: card last 4 */
  | 'last4';

export interface TermGroup {
  id: string;
  description: string;
  kind: TermKind;
  terms: string[];
}

/** Placeholder values used in .env.example and the docs. They are allowed in git. */
export const PLACEHOLDERS = new Set(
  [
    '1111',
    '2222',
    '3333',
    'first last',
    'first',
    'last',
    'you@example.com',
    'budget-inbox@example.com',
    'ask partner',
    'partner spending',
    'budget helper',
  ].map((t) => t.toLowerCase()),
);

const MIN_TERM_LENGTH = 3;

/** Prefix marking a PRIVATE_TERMS line as a person name (matched as a whole and per individual name). */
export const NAME_PREFIX = 'name:';

const isPlaceholder = (term: string) => {
  const t = term.trim().toLowerCase();
  return PLACEHOLDERS.has(t) || t.endsWith('@example.com') || t === 'example.com' || t.endsWith('.example.com');
};

/**
 * `WEB_DOMAIN` as rule terms: the hostname itself and, for a subdomain, its last two labels, which are the registered
 * domain for the usual endings (`app.budget.mydomain.com` → also `mydomain.com`); never a single label (`com`). A
 * trailing dot is dropped. Known limit: under a two-part ending (`budget.mydomain.co.uk`) the last two labels are the
 * ending itself, so only the hostname becomes a term; add the registered domain to PRIVATE_TERMS by hand (SETUP §5).
 */
export function domainTerms(value: string | undefined): string[] {
  const host = (value ?? '').trim().replace(/\.$/, ''); // literal rules ignore case
  if (!host) return [];
  const labels = host.split('.');
  if (labels.length <= 2) return [host];
  const registered = labels.slice(-2).join('.');
  return KNOWN_TWO_PART_ENDINGS.has(registered.toLowerCase()) ? [host] : [host, registered];
}

/** Two-label endings under which the last two labels are not a registered domain (never made a term). */
const KNOWN_TWO_PART_ENDINGS = new Set(['co.uk', 'org.uk', 'me.uk', 'com.au', 'net.au', 'co.nz', 'co.jp', 'com.br']);

const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

/** A full name plus each individual name in it. */
const withNameParts = (names: readonly string[]) => [...names, ...names.flatMap((n) => n.split(/\s+/))];

/**
 * Escape for Go RE2. Apostrophes match both ' and ’ (and are written as \x27 so the regex can sit
 * inside a TOML ''' literal).
 */
export function escapeRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/['’]/g, '[\\x27’]');
}

function termPattern(kind: TermKind, term: string): string {
  return kind === 'name' ? term.trim().split(/\s+/).map(escapeRegex).join('\\s+') : escapeRegex(term);
}

// RE2's \b is ASCII-only, so names use explicit Unicode-aware boundaries (e.g. names starting or ending in é, Å).
const NOT_WORD = '[^\\p{L}\\p{N}_]';

function ruleRegex(kind: TermKind, alternation: string): string {
  switch (kind) {
    case 'name':
      return `(?i)(?:^|${NOT_WORD})(${alternation})(?:${NOT_WORD}|$)`;
    case 'literal':
      return `(?i)(${alternation})`;
    case 'last4':
      return `(?:^|[^0-9])(${alternation})(?:[^0-9]|$)`;
  }
}

const tomlString = (s: string) => JSON.stringify(s);

/** Collect private terms from parsed env files. Unknown or blank keys are skipped. */
export function termGroupsFromEnv(env: Readonly<Record<string, string | undefined>>): TermGroup[] {
  const cardDigits: string[] = [];
  if (env.CARD_ROUTES?.trim()) {
    let routes: unknown;
    try {
      routes = JSON.parse(env.CARD_ROUTES);
    } catch {
      throw new Error('CARD_ROUTES is not valid JSON (run `pnpm config:check`).');
    }
    if (routes && typeof routes === 'object') {
      for (const key of Object.keys(routes)) {
        const m = /:(\d{4})$/.exec(key);
        if (m?.[1]) cardDigits.push(m[1]);
      }
    }
  }

  // MFA_MONEY_OWES_HEADERS (ADR-0032): each header as typed, plus each person it names (whole words).
  const owesHeaders: string[] = [];
  const owesPeople: string[] = [];
  if (env.MFA_MONEY_OWES_HEADERS?.trim()) {
    let headers: unknown;
    try {
      headers = JSON.parse(env.MFA_MONEY_OWES_HEADERS);
    } catch {
      throw new Error('MFA_MONEY_OWES_HEADERS is not valid JSON (run `pnpm config:check`).');
    }
    if (Array.isArray(headers)) {
      const strings = headers.filter((h): h is string => typeof h === 'string');
      owesHeaders.push(...strings);
      const parsed = parseMfaOwesHeaders(strings);
      if (parsed.ok) owesPeople.push(...parsed.value.people);
    }
  }

  const spreadsheetIds = Object.entries(env)
    .filter(([k]) => k.startsWith('BUDGET_SPREADSHEET_ID'))
    .map(([, v]) => v ?? '');

  return [
    {
      id: 'private-partner-name',
      description: 'Partner name (use "partner")',
      kind: 'name',
      terms: withNameParts(splitList(env.PARTNER_NAMES)),
    },
    { id: 'private-self-name', description: 'Owner name', kind: 'name', terms: splitList(env.SELF_NAMES) },
    {
      // The whole label as typed, matched only as a whole: a nickname in it that isn't in PARTNER_NAMES is caught on
      // its own only if it is also listed there or in PRIVATE_TERMS (LOCAL_DEV). The default is a placeholder.
      id: 'private-partner-review-label',
      description: 'PARTNER_REVIEW_LABEL (use the default "Ask partner" in code and docs)',
      kind: 'literal',
      terms: [env.PARTNER_REVIEW_LABEL ?? ''],
    },
    {
      // Same as the review label: the whole label as typed; a first name in it is caught by the partner-name rule.
      id: 'private-partner-tab-label',
      description: 'PARTNER_TAB_LABEL (use the default "Partner spending" or the tab key partner_spending)',
      kind: 'literal',
      terms: [env.PARTNER_TAB_LABEL ?? ''],
    },
    {
      // The private site name (issue #46), as a whole; the public name "Budget Helper" is a placeholder.
      id: 'private-app-name',
      description: 'APP_NAME (use "Budget Helper" or the placeholder "Private Site Name")',
      kind: 'literal',
      terms: [env.APP_NAME ?? ''],
    },
    {
      // The MFA tab's owes headers name the people who share it; names shorter than 3 letters are dropped like any
      // term, but the whole headers still catch them in context.
      id: 'private-mfa-owes',
      description: 'MFA_MONEY_OWES_HEADERS (use the placeholders "Partner Name owes First Last" etc.)',
      kind: 'literal',
      terms: owesHeaders,
    },
    {
      id: 'private-mfa-people',
      description: 'A name from MFA_MONEY_OWES_HEADERS (use First Last, Partner Name, Friend One)',
      kind: 'name',
      terms: withNameParts(owesPeople),
    },
    {
      id: 'private-partner-tab-title',
      description: 'Real partner tab title (use the tab key partner_spending)',
      kind: 'literal',
      terms: [env.TAB_PARTNER_SPENDING_TITLE ?? ''],
    },
    { id: 'private-card-last4', description: 'Card last-4 digits from CARD_ROUTES', kind: 'last4', terms: cardDigits },
    {
      id: 'private-email',
      description: 'Private email address',
      kind: 'literal',
      terms: [...splitList(env.SELF_EMAILS), env.GMAIL_ACCOUNT ?? '', env.ALARM_EMAIL ?? ''],
    },
    { id: 'private-spreadsheet-id', description: 'Budget spreadsheet ID', kind: 'literal', terms: spreadsheetIds },
    {
      // The whole hostname (`budget.<domain>`) and the registered domain under it, so neither the app's address nor a
      // bare mention of the domain reaches git (use budget.example.com).
      id: 'private-domain',
      description: 'WEB_DOMAIN (use budget.example.com)',
      kind: 'literal',
      terms: domainTerms(env.WEB_DOMAIN),
    },
    {
      id: 'private-secret',
      description: 'Credential from .env',
      kind: 'literal',
      terms: SECRET_KEYS.map((k) => env[k] ?? ''),
    },
  ];
}

/** Every key whose value must become a rule; a test feeds each one through `termGroupsFromEnv`. */
export const KEYS_REQUIRING_RULES: readonly string[] = [...PRIVATE_KEYS, ...SECRET_KEYS];

/**
 * Classify free-form terms (CI's PRIVATE_TERMS secret), one per line:
 * `name: First Last` → person name (whole and per name); 4 digits → card last-4; anything else → exact literal.
 */
export function termGroupsFromList(text: string): TermGroup[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  const isName = (l: string) => l.toLowerCase().startsWith(NAME_PREFIX);
  const isLast4 = (l: string) => /^\d{4}$/.test(l);
  return [
    {
      id: 'private-term-name',
      description: 'Private name',
      kind: 'name',
      terms: withNameParts(lines.filter(isName).map((l) => l.slice(NAME_PREFIX.length).trim())),
    },
    { id: 'private-term-last4', description: 'Card last-4 digits', kind: 'last4', terms: lines.filter(isLast4) },
    {
      id: 'private-term',
      description: 'Private value',
      kind: 'literal',
      terms: lines.filter((l) => !isName(l) && !isLast4(l)),
    },
  ];
}

/** Drop blanks, placeholders, too-short terms and duplicates. */
export function cleanGroup(group: TermGroup): TermGroup {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of group.terms) {
    const term = raw.trim();
    const minLength = group.kind === 'last4' ? 4 : MIN_TERM_LENGTH;
    if (term.length < minLength || isPlaceholder(term)) continue;
    if (group.kind === 'last4' && !/^\d{4}$/.test(term)) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  // Longest first so alternation prefers full names over individual names.
  terms.sort((a, b) => b.length - a.length);
  return { ...group, terms };
}

export interface BuildResult {
  toml: string;
  ruleCount: number;
  termCount: number;
  /** Count of last-4 values that look like years (19xx/20xx) and will also match dates. */
  yearLikeLast4: number;
}

export function buildPrivateGitleaksConfig(groups: readonly TermGroup[]): BuildResult {
  const cleaned = groups.map(cleanGroup).filter((g) => g.terms.length > 0);
  const lines = [
    '# GENERATED by `pnpm secrets:gitleaks`. Contains private values: gitignored, never commit or print.',
    '# Note: the default config is extended, so its global path allowlist (lockfiles, images, ...) applies here too.',
    'title = "budget-helper private rules"',
    '',
    '[extend]',
    'useDefault = true',
  ];

  for (const g of cleaned) {
    const alternation = g.terms.map((t) => termPattern(g.kind, t)).join('|');
    // Keywords are a lowercase substring prefilter; use apostrophe-free pieces so both ' and ’ still match.
    const keywords = g.terms.flatMap((t) => t.toLowerCase().split(/[\s'’]+/)).filter((k) => k.length > 0);
    lines.push(
      '',
      '[[rules]]',
      `id = ${tomlString(g.id)}`,
      `description = ${tomlString(g.description)}`,
      `regex = '''${ruleRegex(g.kind, alternation)}'''`,
      'secretGroup = 1',
      `keywords = [${[...new Set(keywords)].map(tomlString).join(', ')}]`,
    );
  }

  const last4 = cleaned.filter((g) => g.kind === 'last4').flatMap((g) => g.terms);
  return {
    toml: lines.join('\n') + '\n',
    ruleCount: cleaned.length,
    termCount: cleaned.reduce((n, g) => n + g.terms.length, 0),
    yearLikeLast4: last4.filter((t) => /^(19|20)\d\d$/.test(t)).length,
  };
}
