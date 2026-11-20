/**
 * Build a private gitleaks config (extends the default ruleset) from private values (ADR-0009).
 * Pure: no I/O. The generated TOML contains the private values, so it is gitignored and must never be printed.
 */

export type TermKind =
  /** whole-word match, whitespace-flexible (person names) */
  | 'name'
  /** exact substring, case-insensitive (emails, IDs, tab titles) */
  | 'literal'
  /** 4 digits not adjacent to other digits (card last 4) */
  | 'last4';

export interface TermGroup {
  id: string;
  description: string;
  kind: TermKind;
  terms: string[];
}

/** Placeholder values used in .env.example and the docs. They are allowed in git. */
export const PLACEHOLDERS = new Set(
  ['1111', '2222', '3333', 'first last', 'first', 'last', 'you@example.com', 'budget-inbox@example.com'].map((t) =>
    t.toLowerCase(),
  ),
);

const MIN_TERM_LENGTH = 3;

const isPlaceholder = (term: string) => {
  const t = term.trim().toLowerCase();
  return PLACEHOLDERS.has(t) || t.endsWith('@example.com');
};

const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

/** Escape for Go RE2. Single quotes become \x27 so the regex can sit inside a TOML ''' literal. */
export function escapeRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/'/g, '\\x27');
}

function termPattern(kind: TermKind, term: string): string {
  switch (kind) {
    case 'name':
      return `\\b${term.trim().split(/\s+/).map(escapeRegex).join('\\s+')}\\b`;
    case 'literal':
      return escapeRegex(term);
    case 'last4':
      return escapeRegex(term);
  }
}

const tomlString = (s: string) => JSON.stringify(s);

/** Collect private terms from a parsed `.env`. Unknown or blank keys are skipped. */
export function termGroupsFromEnv(env: Readonly<Record<string, string | undefined>>): TermGroup[] {
  const partnerNames = splitList(env.PARTNER_NAMES);
  // Each name plus each token (first name, last name) of 3+ characters.
  const partnerTerms = [...partnerNames, ...partnerNames.flatMap((n) => n.split(/\s+/))];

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

  const spreadsheetIds = Object.entries(env)
    .filter(([k]) => k.startsWith('BUDGET_SPREADSHEET_ID'))
    .map(([, v]) => v ?? '');

  return [
    { id: 'private-partner-name', description: 'Partner name (use "partner")', kind: 'name', terms: partnerTerms },
    {
      id: 'private-self-name',
      description: 'Owner name as used by Venmo',
      kind: 'name',
      terms: splitList(env.SELF_NAMES),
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
      terms: [...splitList(env.SELF_EMAILS), env.GMAIL_ACCOUNT ?? ''],
    },
    { id: 'private-spreadsheet-id', description: 'Budget spreadsheet ID', kind: 'literal', terms: spreadsheetIds },
  ];
}

const NAME_LINE = /^[\p{L}][\p{L}' .-]*[\p{L}]$/u;

/** Classify free-form terms (CI's PRIVATE_TERMS secret: one term per line). */
export function termGroupsFromList(text: string): TermGroup[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return [
    {
      id: 'private-term-name',
      description: 'Private name',
      kind: 'name',
      // Each name line plus its individual names, like PARTNER_NAMES in .env mode.
      terms: lines.filter((l) => NAME_LINE.test(l)).flatMap((l) => [l, ...l.split(/\s+/)]),
    },
    {
      id: 'private-term-last4',
      description: 'Card last-4 digits',
      kind: 'last4',
      terms: lines.filter((l) => /^\d{4}$/.test(l)),
    },
    {
      id: 'private-term',
      description: 'Private value',
      kind: 'literal',
      terms: lines.filter((l) => !/^\d{4}$/.test(l) && !NAME_LINE.test(l)),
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
  // Longest first so alternation prefers full names over tokens.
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
    'title = "budget-helper private rules"',
    '',
    '[extend]',
    'useDefault = true',
  ];

  for (const g of cleaned) {
    const alternation = g.terms.map((t) => termPattern(g.kind, t)).join('|');
    const regex = g.kind === 'last4' ? `(?:^|[^0-9])(${alternation})(?:[^0-9]|$)` : `(?i)(${alternation})`;
    const keywords = g.kind === 'name' ? g.terms.flatMap((t) => t.split(/\s+/)) : g.terms;
    lines.push(
      '',
      '[[rules]]',
      `id = ${tomlString(g.id)}`,
      `description = ${tomlString(g.description)}`,
      `regex = '''${regex}'''`,
      'secretGroup = 1',
      `keywords = [${[...new Set(keywords.map((k) => k.toLowerCase()))].map(tomlString).join(', ')}]`,
    );
    if (g.kind === 'last4') {
      // Lockfile integrity hashes contain random digit runs.
      lines.push('[[rules.allowlists]]', `paths = ['''(^|/)pnpm-lock\\.yaml$''']`);
    }
  }

  const last4 = cleaned.filter((g) => g.kind === 'last4').flatMap((g) => g.terms);
  return {
    toml: lines.join('\n') + '\n',
    ruleCount: cleaned.length,
    termCount: cleaned.reduce((n, g) => n + g.terms.length, 0),
    yearLikeLast4: last4.filter((t) => /^(19|20)\d\d$/.test(t)).length,
  };
}
