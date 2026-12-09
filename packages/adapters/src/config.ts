/**
 * Application configuration: the single place env vars are read and validated (ARCHITECTURE §8).
 *
 * Locally the input is `.env`; on AWS it is Lambda env vars + SSM. Every key in `.env.example`
 * has an entry in `CONFIG_KEYS`. Reports produced here contain key names and generic reasons
 * only, NEVER values: several keys are private (ADR-0009) or secret.
 */
import {
  MAX_APP_NAME,
  MAX_PARTNER_REVIEW_LABEL,
  MAX_PARTNER_TAB_LABEL,
  MfaOwesHeaders,
  ResolveAction,
  SpendingTabKey,
} from '@budget-helper/contracts';
import { z } from 'zod';
import { parseServiceAccountKey } from './google/service-account.js';

/** Raw env input: empty strings are treated as "not set". */
export type RawEnv = Readonly<Record<string, string | undefined>>;

const nonEmpty = z.string().trim().min(1);

const csv = <T extends z.ZodType<string, string>>(item: T) =>
  z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    )
    .pipe(z.array(item).min(1));

const email = z.email();

/**
 * `GITHUB_REPO` as GitHub's OIDC subject names the repository: `owner/repo`, or with GitHub's immutable subject
 * `owner@<owner id>/repo@<repo id>` (both ids or neither). Shared with `infra/`'s Deploy stack.
 */
export const GITHUB_REPO_PATTERN = /^(?:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+|[A-Za-z0-9-]+@[0-9]+\/[A-Za-z0-9._-]+@[0-9]+)$/;

// Card-routed purchases only ever land on the spending-style tabs.
const CardRouteTab = SpendingTabKey;
const CardRouteKey = z.string().regex(/^[a-z][a-z0-9-]*:(\d{4}|\*)$/, 'keys must be issuer:last4 or issuer:*');
const CardRoutes = z.record(CardRouteKey, z.object({ tab: CardRouteTab, method: nonEmpty }));

const cardRoutes = z
  .string()
  .transform((s, ctx) => {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      // Do not surface the JSON.parse message: it quotes the input.
      ctx.addIssue({ code: 'custom', message: 'must be valid JSON' });
      return z.NEVER;
    }
  })
  .pipe(CardRoutes);

const base64Secret = z
  .string()
  .refine(
    (s) => /^[A-Za-z0-9+/]+={0,2}$/.test(s) && Buffer.from(s, 'base64').length >= 32,
    'must be base64 encoding at least 32 bytes',
  );

const regexSource = z.string().transform((s, ctx) => {
  try {
    return new RegExp(s, 'i');
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a valid regular expression' });
    return z.NEVER;
  }
});

/** Field schemas. Optional keys are wrapped with `.optional()`; conditional requirements live in `refine` below. */
const fields = {
  // Runtime
  NODE_ENV: z.enum(['development', 'test', 'production']),
  /** The origin the browser uses (the sign-in redirect URI is built from it): scheme, host and port, no path. */
  APP_BASE_URL: z
    .url()
    .refine(
      (u) => /^https?:\/\//.test(u) && new URL(u).origin === u,
      'must be an http(s) origin with no path or trailing slash',
    ),
  API_PORT: z.coerce.number().int().min(1).max(65535),
  TZ_LOCAL: z.literal('America/New_York', 'must be America/New_York'),

  // Owner / partner identity [private]
  SELF_NAMES: csv(nonEmpty),
  SELF_EMAILS: csv(email),
  PARTNER_NAMES: csv(nonEmpty),
  VENMO_DIRECT_OWNER: z.enum(['self', 'partner']),
  /**
   * The "Ask partner" flag's label in the web app (item 4 before Stage 8). Optional: unset means
   * `DEFAULT_PARTNER_REVIEW_LABEL`. May contain the partner's name: sent only to signed-in users, never logged.
   */
  PARTNER_REVIEW_LABEL: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PARTNER_REVIEW_LABEL, `must be at most ${MAX_PARTNER_REVIEW_LABEL} characters`)
    .refine((s) => !/[\r\n]/.test(s), 'must be one line')
    .optional(),
  /**
   * The `partner_spending` tab's name in the web app. Optional: unset means `DEFAULT_PARTNER_TAB_LABEL`. May contain
   * the partner's name: sent only to signed-in users, never logged.
   */
  PARTNER_TAB_LABEL: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PARTNER_TAB_LABEL, `must be at most ${MAX_PARTNER_TAB_LABEL} characters`)
    .refine((s) => !/[\r\n]/.test(s), 'must be one line')
    .optional(),
  /**
   * The private site name (issue #46): shown in the header and the browser tab, only to signed-in users with the
   * `site_name` permission (by `GET /me`). Optional: unset means everyone sees `PUBLIC_APP_NAME`. Never logged, never built
   * into the web app (its files are public on AWS).
   */
  APP_NAME: z
    .string()
    .trim()
    .min(1)
    .max(MAX_APP_NAME, `must be at most ${MAX_APP_NAME} characters`)
    .refine((s) => !/[\r\n]/.test(s), 'must be one line')
    .optional(),

  // Gmail
  GMAIL_ACCOUNT: email,
  GMAIL_OAUTH_CLIENT_ID: nonEmpty,
  GMAIL_OAUTH_CLIENT_SECRET: nonEmpty,
  GMAIL_REFRESH_TOKEN: nonEmpty,
  /**
   * What resolving an email does (DESIGN §11, ADR-0023). Required, no default. Local dev: `none` or `label`, never
   * `trash` (CLAUDE.md rule 3); the Stage 8 cut-over's `.env.prod-local` and AWS use `label`, `trash` only if the
   * owner opts in (ADR-0028).
   */
  GMAIL_RESOLVE_ACTION: ResolveAction,
  INGEST_SENDERS: csv(email),
  CALCIO_SUBJECT_REGEX: regexSource,

  // Google Sheets
  /** Locally: the gitignored key file (SETUP §2.7). Exactly one of this and `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`. */
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: nonEmpty.optional(),
  /**
   * On AWS (Stage 9a): the key file's JSON itself, from SSM (`pnpm ssm:put` reads the file named by
   * `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` and stores its contents under this key). Secret. Checked with the same parser as
   * the file, so a bad value fails at cold start with field names only.
   */
  GOOGLE_SERVICE_ACCOUNT_KEY_JSON: z
    .string()
    .refine((s) => {
      try {
        parseServiceAccountKey(s);
        return true;
      } catch {
        return false;
      }
    }, 'must be a service-account key (JSON with type, client_email and private_key)')
    .optional(),
  BUDGET_SPREADSHEET_ID: z.string().regex(/^[A-Za-z0-9_-]{20,}$/, 'must look like a spreadsheet ID'),
  TAB_SPENDING_TITLE: nonEmpty,
  TAB_PARTNER_SPENDING_TITLE: nonEmpty,
  TAB_CALCIO_TITLE: nonEmpty,
  TAB_MFA_MONEY_TITLE: nonEmpty,
  /**
   * The "Grocery stores tracked" tab (issue #43): one column, `Store Name`, read only (never written), giving the
   * Period options of a `groceries` row. Optional: unset turns the store list off (no dropdown, no "isn't in the list"
   * warning). Must match the tab's title exactly (like every `TAB_*_TITLE`, surrounding spaces are trimmed).
   */
  TAB_GROCERY_STORES_TITLE: nonEmpty.optional(),
  /**
   * The `mfa_money` tab's three "owes" headers, columns E–G in order, exactly as in row 1, as a JSON array (issue #40,
   * ADR-0032): `["Partner Name owes First Last","Friend One owes First Last","Partner Name owes Friend One"]`. Each must
   * read "<name> owes <name>", naming three people, one column per pair. They name people: private, never logged.
   */
  MFA_MONEY_OWES_HEADERS: z.string().transform((s, ctx) => {
    let value: unknown;
    try {
      value = JSON.parse(s) as unknown;
    } catch {
      // Do not surface the JSON.parse message: it quotes the input.
      ctx.addIssue({ code: 'custom', message: 'must be a JSON array of 3 strings' });
      return z.NEVER;
    }
    const parsed = MfaOwesHeaders.safeParse(value);
    if (!parsed.success) {
      // The issue messages are value-free (`parseMfaOwesHeaders`); a type error says only what's expected.
      const first = parsed.error.issues[0];
      ctx.addIssue({
        code: 'custom',
        message: first?.code === 'custom' ? first.message : 'must be a JSON array of 3 strings',
      });
      return z.NEVER;
    }
    return parsed.data;
  }),

  // Card routing [private]
  CARD_ROUTES: cardRoutes,

  // App login
  LOGIN_OAUTH_CLIENT_ID: nonEmpty,
  LOGIN_OAUTH_CLIENT_SECRET: nonEmpty,
  SESSION_JWT_SECRET: base64Secret,

  // AWS / data
  AWS_REGION: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'must be an AWS region'),
  AWS_PROFILE: nonEmpty.optional(),
  DYNAMODB_ENDPOINT: z.url().optional(),
  TABLE_PREFIX: z.string().regex(/^[A-Za-z0-9_.-]+$/, 'must be letters, digits, _ . -'),
  BLOB_STORE: z.enum(['fs', 's3']),
  BLOB_FS_DIR: nonEmpty.optional(),
  BLOB_S3_BUCKET: nonEmpty.optional(),

  // AI
  /**
   * `anthropic` = AI on (Claude through Anthropic's API, ADR-0027); `off` = AI off (production without AI); `fake` =
   * the same placeholders, for dev/tests. The former `bedrock` is refused like any unknown value.
   */
  SUGGESTER: z.enum(['anthropic', 'off', 'fake']),
  /** The API key of the `budget-helper` workspace (SETUP §4b). Secret. */
  ANTHROPIC_API_KEY: nonEmpty.optional(),
  /** e.g. `claude-haiku-5-5`. */
  ANTHROPIC_MODEL_ID: nonEmpty.optional(),

  // Sync now
  /** The sync Lambda that "Sync now" invokes (AWS, Stage 9a). Unset locally: the API runs sync in-process. */
  SYNC_FUNCTION_NAME: nonEmpty.optional(),

  // AWS deploy (Stage 9a)
  /**
   * Where CloudWatch alarms are emailed (the `Ops` part of the CDK app's SNS topic). Read only by `infra/` from
   * `.env.aws`; no Lambda reads it. Private: an address.
   */
  ALARM_EMAIL: email.optional(),

  // AWS deploy (Stage 9b)
  /**
   * The app's own hostname, e.g. `budget.example.com` (no scheme, no path): CDK gives CloudFront this name and an ACM
   * certificate for it (DNS at Porkbun). Unset: the app stays on its `…cloudfront.net` address. Read only by `infra/`
   * from `.env.aws`; no Lambda reads it (they get `APP_BASE_URL`, which must then be `https://<WEB_DOMAIN>`).
   * Private: the domain may carry the owner's name.
   */
  WEB_DOMAIN: z
    .string()
    .trim()
    .regex(
      /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
      'must be a lowercase hostname like budget.example.com (no https://, no path)',
    )
    .optional(),
  /**
   * The GitHub repository whose `main` branch may deploy, exactly as its OIDC token's subject names it (the
   * `BudgetHelper-Deploy` stack's trust, ADR-0030): `owner/repo`, or `owner@<id>/repo@<id>` when the repository uses
   * GitHub's immutable subject (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub` shows `sub_claim_prefix`;
   * DEPLOY "Pipeline"). Read only by `infra/` from `.env.aws`.
   */
  GITHUB_REPO: z
    .string()
    .trim()
    .regex(GITHUB_REPO_PATTERN, 'must be owner/repo, or owner@<id>/repo@<id> (DEPLOY "Pipeline")')
    .optional(),

  // Testing
  LIVE_TESTS: z.enum(['0', '1']).transform((v) => v === '1'),
} as const;

export type ConfigKey = keyof typeof fields;
export const CONFIG_KEYS = Object.keys(fields) as ConfigKey[];

/**
 * Keys whose values identify people, accounts or cards and must never reach git (ADR-0009).
 * `pnpm secrets:gitleaks` turns every one of them into a rule (enforced by a test).
 */
export const PRIVATE_KEYS = [
  'SELF_NAMES',
  'SELF_EMAILS',
  'PARTNER_NAMES',
  'PARTNER_REVIEW_LABEL',
  'PARTNER_TAB_LABEL',
  'APP_NAME',
  'MFA_MONEY_OWES_HEADERS',
  'GMAIL_ACCOUNT',
  'BUDGET_SPREADSHEET_ID',
  'TAB_PARTNER_SPENDING_TITLE',
  'CARD_ROUTES',
  'ALARM_EMAIL',
  'WEB_DOMAIN',
] as const satisfies readonly ConfigKey[];

/** Credentials. Also turned into gitleaks rules: generic secret rules don't catch bare tokens or base64 keys. */
export const SECRET_KEYS = [
  'GMAIL_OAUTH_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'LOGIN_OAUTH_CLIENT_SECRET',
  'SESSION_JWT_SECRET',
  'ANTHROPIC_API_KEY',
  'GOOGLE_SERVICE_ACCOUNT_KEY_JSON',
] as const satisfies readonly ConfigKey[];

/**
 * Keys that were replaced by another key. A leftover one must never silently mean something (or nothing), so it is
 * refused with a message naming its replacement: by `config:check`, by `loadConfig`, and by every subset loader that
 * includes the replacement. (Removed keys with no replacement, like `AUTO_TRASH_IGNORED`, are just "unknown".) An
 * empty leftover (`GMAIL_TRASH_ENABLED=`) counts as unset, like every blank line, so it isn't refused: it means nothing.
 */
export const REPLACED_KEYS: Readonly<Record<string, ConfigKey>> = {
  GMAIL_TRASH_ENABLED: 'GMAIL_RESOLVE_ACTION',
};

function replacedKeyStatuses(input: Record<string, string>, only?: ReadonlySet<string>): KeyStatus[] {
  return Object.entries(REPLACED_KEYS)
    .filter(([old, replacement]) => old in input && (only === undefined || only.has(replacement)))
    .map(([old, replacement]) => ({
      key: old,
      status: 'invalid',
      reason: `replaced by ${replacement}: remove this line and set ${replacement}=none|label|trash`,
    }));
}

/** Env var names, for telling real keys apart from malformed `.env` lines (which can contain values). */
export const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Required only in some setups: `key` is required when `when(parsed)` holds. */
const conditional: readonly { key: ConfigKey; when: (c: Record<string, unknown>) => boolean; reason: string }[] = [
  { key: 'BLOB_FS_DIR', when: (c) => c.BLOB_STORE === 'fs', reason: 'required when BLOB_STORE=fs' },
  { key: 'BLOB_S3_BUCKET', when: (c) => c.BLOB_STORE === 's3', reason: 'required when BLOB_STORE=s3' },
  { key: 'ANTHROPIC_API_KEY', when: (c) => c.SUGGESTER === 'anthropic', reason: 'required when SUGGESTER=anthropic' },
  { key: 'ANTHROPIC_MODEL_ID', when: (c) => c.SUGGESTER === 'anthropic', reason: 'required when SUGGESTER=anthropic' },
  {
    key: 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
    when: (c) => c.GOOGLE_SERVICE_ACCOUNT_KEY_JSON === undefined,
    reason: 'required unless GOOGLE_SERVICE_ACCOUNT_KEY_JSON is set (AWS)',
  },
];

/** Pairs where at most one may be set: `key` is refused when `other` is set too. */
const exclusive: readonly { key: ConfigKey; other: ConfigKey; reason: string }[] = [
  {
    key: 'GOOGLE_SERVICE_ACCOUNT_KEY_JSON',
    other: 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
    reason: 'set only one of GOOGLE_SERVICE_ACCOUNT_KEY_FILE (local) and GOOGLE_SERVICE_ACCOUNT_KEY_JSON (AWS)',
  },
];

export const ConfigSchema = z.object(fields).superRefine((c, ctx) => {
  for (const rule of conditional) {
    if (rule.when(c) && c[rule.key] === undefined) {
      ctx.addIssue({ code: 'custom', path: [rule.key], message: rule.reason });
    }
  }
  for (const rule of exclusive) {
    if (c[rule.key] !== undefined && c[rule.other] !== undefined) {
      ctx.addIssue({ code: 'custom', path: [rule.key], message: rule.reason });
    }
  }
});

export type Config = z.infer<typeof ConfigSchema>;

export type KeyStatus =
  | { key: string; status: 'set' }
  | { key: string; status: 'unset'; note: 'optional' }
  | { key: string; status: 'missing'; reason?: string }
  | { key: string; status: 'invalid'; reason: string }
  | { key: string; status: 'unknown' };

/** Drop empty strings so blank `.env` entries count as "not set". */
function normalize(env: RawEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v.trim() !== '') out[k] = v;
  }
  return out;
}

/**
 * A value-free description of a zod issue. Built from the issue code and schema-defined fields only;
 * zod messages are used just for our own `custom` issues, whose text never includes input.
 */
function safeReason(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'custom':
      return issue.message;
    case 'invalid_type':
      return `expected ${issue.expected}`;
    case 'invalid_value':
      return `expected one of ${issue.values.map((v) => JSON.stringify(v)).join(', ')}`;
    case 'invalid_format':
      return issue.format === 'regex' ? issue.message : `invalid ${issue.format}`;
    case 'too_small':
      return issue.origin === 'array' ? 'must not be empty' : 'too small or too short';
    case 'too_big':
      return 'too big or too long';
    case 'invalid_key':
      return 'contains an invalid key';
    default:
      return issue.code.replaceAll('_', ' ');
  }
}

/**
 * Validate `env` and return one status per key (known keys first, then unknown keys in the input).
 * `unknownKeysFrom` limits the "unknown" check to a specific key set (e.g. the keys in a `.env` file),
 * since `process.env` contains plenty of unrelated variables.
 */
export function checkConfig(env: RawEnv, unknownKeysFrom: readonly string[] = []): KeyStatus[] {
  const input = normalize(env);
  const result = ConfigSchema.safeParse(input);
  const reasons = new Map<string, z.core.$ZodIssue[]>();
  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? '');
      reasons.set(key, [...(reasons.get(key) ?? []), issue]);
    }
  }
  // zod skips the object-level refinement while any field is invalid, so evaluate conditional
  // requirements on the raw input too: they must show up even when other keys are missing.
  for (const rule of conditional) {
    const already = reasons.get(rule.key)?.some((i) => i.code === 'custom') ?? false;
    if (!already && rule.when(input) && !(rule.key in input)) {
      reasons.set(rule.key, [
        ...(reasons.get(rule.key) ?? []),
        { code: 'custom', path: [rule.key], message: rule.reason, input: undefined },
      ]);
    }
  }
  for (const rule of exclusive) {
    const already = reasons.get(rule.key)?.some((i) => i.code === 'custom' && i.message === rule.reason) ?? false;
    if (!already && rule.key in input && rule.other in input) {
      reasons.set(rule.key, [
        ...(reasons.get(rule.key) ?? []),
        { code: 'custom', path: [rule.key], message: rule.reason, input: undefined },
      ]);
    }
  }

  const statuses: KeyStatus[] = CONFIG_KEYS.map((key): KeyStatus => {
    const present = key in input;
    const issues = reasons.get(key);
    if (issues) {
      if (!present) {
        // Only our own conditional-requirement messages are worth showing for an absent key.
        const custom = issues.filter((i) => i.code === 'custom').map((i) => i.message);
        return custom.length ? { key, status: 'missing', reason: custom.join('; ') } : { key, status: 'missing' };
      }
      return { key, status: 'invalid', reason: [...new Set(issues.map(safeReason))].join('; ') };
    }
    if (present) return { key, status: 'set' };
    return { key, status: 'unset', note: 'optional' };
  });

  statuses.push(...replacedKeyStatuses(input));
  const known = new Set<string>([...CONFIG_KEYS, ...Object.keys(REPLACED_KEYS)]);
  for (const key of unknownKeysFrom) {
    // A "key" that isn't an env-var name came from a malformed line and may contain a value: never echo it.
    if (!known.has(key) && ENV_KEY_PATTERN.test(key)) statuses.push({ key, status: 'unknown' });
  }
  return statuses;
}

export function isConfigOk(statuses: readonly KeyStatus[]): boolean {
  return statuses.every((s) => s.status === 'set' || s.status === 'unset' || s.status === 'unknown');
}

export function formatStatus(s: KeyStatus): string {
  switch (s.status) {
    case 'set':
      return 'set';
    case 'unset':
      return 'unset (optional)';
    case 'missing':
      return s.reason ? `missing (${s.reason})` : 'missing';
    case 'invalid':
      return `invalid (${s.reason})`;
    case 'unknown':
      return 'unknown key (ignored)';
  }
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(readonly statuses: readonly KeyStatus[]) {
    const bad = statuses.filter((s) => s.status === 'missing' || s.status === 'invalid');
    super(
      `Invalid configuration (run \`pnpm config:check\`):\n` +
        bad.map((s) => `  ${s.key}: ${formatStatus(s)}`).join('\n'),
    );
  }
}

/** Parse and validate config, failing fast with a value-free error. */
export function loadConfig(env: RawEnv): Config {
  const input = normalize(env);
  const result = ConfigSchema.safeParse(input);
  if (!result.success || replacedKeyStatuses(input).length > 0) throw new ConfigError(checkConfig(env));
  return result.data;
}

/**
 * A schema for a subset of the config keys, with the conditional requirements among them. Used by CLIs and live tests
 * that need only part of the configuration, so they work before the rest is set up.
 */
function subsetSchema<const K extends ConfigKey>(keys: readonly K[]) {
  const keySet = new Set<string>(keys);
  return z
    .object(Object.fromEntries(keys.map((k) => [k, fields[k]])) as Pick<typeof fields, K>)
    .superRefine((c, ctx) => {
      for (const rule of conditional) {
        if (keySet.has(rule.key) && rule.when(c) && (c as Record<string, unknown>)[rule.key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [rule.key], message: rule.reason });
        }
      }
      const values = c as Record<string, unknown>;
      for (const rule of exclusive) {
        if (keySet.has(rule.key) && values[rule.key] !== undefined && values[rule.other] !== undefined) {
          ctx.addIssue({ code: 'custom', path: [rule.key], message: rule.reason });
        }
      }
    });
}

/** Parse `env` with a subset schema. The error lists only the subset's keys, never values. */
function loadSubset<T>(schema: z.ZodType<T>, keys: readonly ConfigKey[], env: RawEnv): T {
  const input = normalize(env);
  const result = schema.safeParse(input);
  const keySet = new Set<string>(keys);
  const replaced = replacedKeyStatuses(input, keySet);
  if (!result.success || replaced.length > 0) {
    const leftovers = new Set(replaced.map((s) => s.key));
    throw new ConfigError(checkConfig(env).filter((s) => keySet.has(s.key) || leftovers.has(s.key)));
  }
  return result.data;
}

/**
 * The keys the data CLIs (`db:*`, `migrate`, `users:*`, `meta:unlock`) need. They validate only these, so they work
 * before Google login, Sheets or the AI are set up.
 */
export const DATA_CONFIG_KEYS = [
  'AWS_REGION',
  'AWS_PROFILE',
  'DYNAMODB_ENDPOINT',
  'TABLE_PREFIX',
  'BLOB_STORE',
  'BLOB_FS_DIR',
  'BLOB_S3_BUCKET',
] as const satisfies readonly ConfigKey[];
export const DataConfigSchema = subsetSchema(DATA_CONFIG_KEYS);
export type DataConfig = z.infer<typeof DataConfigSchema>;

/** Like `loadConfig`, for `DATA_CONFIG_KEYS` only. */
export function loadDataConfig(env: RawEnv): DataConfig {
  return loadSubset(DataConfigSchema, DATA_CONFIG_KEYS, env);
}

/** What the Gmail adapter needs: the inbox credentials and what resolving an email does. */
export const GMAIL_CONFIG_KEYS = [
  'GMAIL_ACCOUNT',
  'GMAIL_OAUTH_CLIENT_ID',
  'GMAIL_OAUTH_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'GMAIL_RESOLVE_ACTION',
] as const satisfies readonly ConfigKey[];
export const GmailConfigSchema = subsetSchema(GMAIL_CONFIG_KEYS);
export type GmailConfig = z.infer<typeof GmailConfigSchema>;

/** Like `loadConfig`, for `GMAIL_CONFIG_KEYS` only. */
export function loadGmailConfig(env: RawEnv): GmailConfig {
  return loadSubset(GmailConfigSchema, GMAIL_CONFIG_KEYS, env);
}

/** What the Sheets adapter needs: the service-account key, the spreadsheet and the tab titles. */
export const SHEETS_CONFIG_KEYS = [
  'GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
  'GOOGLE_SERVICE_ACCOUNT_KEY_JSON',
  'BUDGET_SPREADSHEET_ID',
  'TAB_SPENDING_TITLE',
  'TAB_PARTNER_SPENDING_TITLE',
  'TAB_CALCIO_TITLE',
  'TAB_MFA_MONEY_TITLE',
  'TAB_GROCERY_STORES_TITLE',
  'MFA_MONEY_OWES_HEADERS',
] as const satisfies readonly ConfigKey[];
export const SheetsConfigSchema = subsetSchema(SHEETS_CONFIG_KEYS);
export type SheetsConfig = z.infer<typeof SheetsConfigSchema>;

/** Like `loadConfig`, for `SHEETS_CONFIG_KEYS` only. */
export function loadSheetsConfig(env: RawEnv): SheetsConfig {
  return loadSubset(SheetsConfigSchema, SHEETS_CONFIG_KEYS, env);
}

/**
 * What `pnpm sync` / `sync:init` need: data, Gmail, Sheets (the duplicate check and the AI's examples read the tabs),
 * identity and routing, and the suggester (`ANTHROPIC_*` are required only with `SUGGESTER=anthropic`). Not the login keys
 * (Stage 6a).
 */
export const SYNC_CONFIG_KEYS = [
  ...DATA_CONFIG_KEYS,
  ...GMAIL_CONFIG_KEYS,
  ...SHEETS_CONFIG_KEYS,
  'SELF_EMAILS',
  'SELF_NAMES',
  'PARTNER_NAMES',
  'VENMO_DIRECT_OWNER',
  'CALCIO_SUBJECT_REGEX',
  'CARD_ROUTES',
  'SUGGESTER',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL_ID',
] as const satisfies readonly ConfigKey[];
export const SyncConfigSchema = subsetSchema(SYNC_CONFIG_KEYS);
export type SyncConfig = z.infer<typeof SyncConfigSchema>;

/** Like `loadConfig`, for `SYNC_CONFIG_KEYS` only. */
export function loadSyncConfig(env: RawEnv): SyncConfig {
  return loadSubset(SyncConfigSchema, SYNC_CONFIG_KEYS, env);
}

/**
 * What the API needs: everything sync needs (Stage 6b: it trashes mail, writes the sheet, reads candidates and runs
 * "Sync now" in-process locally), plus the runtime keys, the login keys and the sync Lambda's name (AWS only).
 */
export const API_CONFIG_KEYS = [
  ...SYNC_CONFIG_KEYS,
  'NODE_ENV',
  'APP_BASE_URL',
  'API_PORT',
  'LOGIN_OAUTH_CLIENT_ID',
  'LOGIN_OAUTH_CLIENT_SECRET',
  'SESSION_JWT_SECRET',
  'SYNC_FUNCTION_NAME',
  'PARTNER_REVIEW_LABEL',
  'PARTNER_TAB_LABEL',
  'APP_NAME',
] as const satisfies readonly ConfigKey[];
export const ApiConfigSchema = subsetSchema(API_CONFIG_KEYS);
export type ApiConfig = z.infer<typeof ApiConfigSchema>;

/** Like `loadConfig`, for `API_CONFIG_KEYS` only. */
export function loadApiConfig(env: RawEnv): ApiConfig {
  return loadSubset(ApiConfigSchema, API_CONFIG_KEYS, env);
}
