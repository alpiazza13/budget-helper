import { z } from 'zod';
import { AiIssue } from './ai-health.js';
import { EmailDisposition, Interaction, ParsingRules, ResolveAction, SourceEmail } from './entities.js';
import { MfaOwesHeaders } from './mfa.js';
import { DataRowNumber, Operation } from './operations.js';
import { IsoDateTime, Ulid } from './primitives.js';
import { MAX_PARTNER_TAB_LABEL, SheetSpendingRow, SpendingTabKey, TabKey } from './rows.js';
import {
  AskPartner,
  MAX_ASK_PARTNER_TEXT,
  MAX_PARTNER_REVIEW_LABEL,
  Suggestion,
  SuggestionStatus,
} from './suggestion.js';

/*
 * Request and response bodies of the API (ARCHITECTURE §5). The routes in apps/api use these as their OpenAPI
 * schemas, so the generated client types and the server agree.
 */

const Version = z.number().int().min(0);
const PageCursor = z.string().min(1).max(2000);
const PageLimit = z.coerce.number().int().min(1).max(100);

// ---------- Suggestions ----------

export const SuggestionListQuery = z.strictObject({
  status: SuggestionStatus.default('pending'),
  /** `true`: only suggestions flagged "Ask partner" (item 4 before Stage 8); the web app uses it with `pending`. */
  askPartner: z.enum(['true']).optional(),
  cursor: PageCursor.optional(),
  limit: PageLimit.optional(),
});
export type SuggestionListQuery = z.infer<typeof SuggestionListQuery>;

export const SuggestionPage = z.strictObject({
  items: z.array(Suggestion),
  cursor: PageCursor.optional(),
});
export type SuggestionPage = z.infer<typeof SuggestionPage>;

/** What a suggestion's source email looks like next to it. No body: that is `GET /emails/{id}/raw`. */
export const EmailSummary = SourceEmail.pick({
  messageId: true,
  from: true,
  subject: true,
  internalDate: true,
  disposition: true,
  resolved: true,
  dismissedAt: true,
  gaveUp: true,
});
export type EmailSummary = z.infer<typeof EmailSummary>;

export const SuggestionDetail = z.strictObject({
  suggestion: Suggestion,
  emails: z.array(EmailSummary),
  /** Source messages with no stored email (sync gave up on storing it after creating the suggestion; RUNBOOK). */
  missingMessageIds: z.array(z.string()),
  interactions: z.array(Interaction),
});
export type SuggestionDetail = z.infer<typeof SuggestionDetail>;

export const EditSuggestionBody = z.strictObject({ version: Version, operations: z.array(Operation) });
export type EditSuggestionBody = z.infer<typeof EditSuggestionBody>;

/** `operations` replaces the stored ones before publishing (edit-then-approve, or a completed fallback draft). */
export const ApproveSuggestionBody = z.strictObject({ version: Version, operations: z.array(Operation).optional() });
export type ApproveSuggestionBody = z.infer<typeof ApproveSuggestionBody>;

export const RejectSuggestionBody = z.strictObject({ version: Version, note: z.string().max(2000).optional() });
export type RejectSuggestionBody = z.infer<typeof RejectSuggestionBody>;

/** Flag a pending suggestion "Ask partner", with an optional question (item 4 before Stage 8). */
export const AskPartnerBody = z.strictObject({ version: Version, question: AskPartner.shape.question });
export type AskPartnerBody = z.infer<typeof AskPartnerBody>;

/** Clear the flag and hand the suggestion back, with an optional reply. It stays pending. */
export const AnswerPartnerBody = z.strictObject({
  version: Version,
  note: z.string().trim().min(1).max(MAX_ASK_PARTNER_TEXT).optional(),
});
export type AnswerPartnerBody = z.infer<typeof AnswerPartnerBody>;

export const RetrySuggestionBody = z.strictObject({ version: Version });
export type RetrySuggestionBody = z.infer<typeof RetrySuggestionBody>;

/** Point an adjust at a sheet row (DESIGN §8). The server reads the row and builds the snapshot itself. */
export const PickRowBody = z.strictObject({
  version: Version,
  opIndex: z.number().int().min(0),
  rowNumber: DataRowNumber,
});
export type PickRowBody = z.infer<typeof PickRowBody>;

export const Candidate = z.strictObject({
  rowNumber: DataRowNumber,
  row: SheetSpendingRow,
  /** Higher is a better match; only the order is meaningful. */
  score: z.number(),
});
export type Candidate = z.infer<typeof Candidate>;

/** Ranked rows for each adjust of a suggestion, best first, at most 5 each (DESIGN §8). */
export const CandidatesResponse = z.strictObject({
  adjusts: z.array(
    z.strictObject({
      opIndex: z.number().int().min(0),
      tabKey: SpendingTabKey,
      candidates: z.array(Candidate),
    }),
  ),
});
export type CandidatesResponse = z.infer<typeof CandidatesResponse>;

// ---------- Emails ----------

export const EmailListQuery = z.strictObject({
  disposition: EmailDisposition.default('unparsed'),
  /** `false`: only emails still waiting (Needs attention); `true`: only dismissed ones; absent: all. */
  dismissed: z.enum(['true', 'false']).optional(),
  cursor: PageCursor.optional(),
  limit: PageLimit.optional(),
});
export type EmailListQuery = z.infer<typeof EmailListQuery>;

export const EmailPage = z.strictObject({ items: z.array(SourceEmail), cursor: PageCursor.optional() });
export type EmailPage = z.infer<typeof EmailPage>;

export const EmailDetail = z.strictObject({ email: SourceEmail, suggestions: z.array(Suggestion) });
export type EmailDetail = z.infer<typeof EmailDetail>;

export const RawFormat = z.enum(['html', 'text', 'headers']);
export type RawFormat = z.infer<typeof RawFormat>;

export const RawEmailQuery = z.strictObject({ format: RawFormat.default('text') });

/**
 * Raw content as a JSON string, never served as `text/html`: opening the URL can't render email HTML on the API's
 * origin. The web app puts `html` into a sandboxed iframe's `srcdoc` (DESIGN §13).
 */
export const RawEmail = z.strictObject({ format: RawFormat, content: z.string() });
export type RawEmail = z.infer<typeof RawEmail>;

export const DismissEmailBody = z.strictObject({ version: Version });
export type DismissEmailBody = z.infer<typeof DismissEmailBody>;

/** "Add to budget": make a `manual` suggestion from an unparsed or ignored email (item 5 before Stage 8). */
export const AddFromEmailBody = z.strictObject({ version: Version });
export type AddFromEmailBody = z.infer<typeof AddFromEmailBody>;

// ---------- Sync ----------

export const SyncStarted = z.strictObject({ runId: Ulid });
export type SyncStarted = z.infer<typeof SyncStarted>;

export const SyncStatus = z.strictObject({
  /** False until `pnpm sync:init` has set a starting point. */
  initialized: z.boolean(),
  /** When the last finished run started. */
  lastRunAt: IsoDateTime.optional(),
  lastSuccessAt: IsoDateTime.optional(),
  lastError: z.string().optional(),
  /** The last run's AI problem, if not cleared since (the Sync chip turns amber; item 7 before Stage 8). */
  lastAiIssue: AiIssue.optional(),
  /** The last "Sync now". */
  lastRequestedAt: IsoDateTime.optional(),
  pendingCount: z.number().int().min(0),
  /** `GMAIL_RESOLVE_ACTION`: what Dismiss (and resolving after approve/reject) does in Gmail, for the app's copy. */
  resolveAction: ResolveAction,
  /**
   * `GMAIL_ACCOUNT`, the budget inbox, for "Open in Gmail" links (Google's account chooser picks it by address, so the
   * browser's account order doesn't matter; owner decision Q3, item 3 before Stage 8). Shown only to signed-in users;
   * never logged.
   */
  gmailAccount: z.email(),
  /**
   * The "Ask partner" flag's label (`PARTNER_REVIEW_LABEL`, default "Ask partner"; item 4 before Stage 8). May contain
   * the partner's name: shown only to signed-in users, never logged.
   */
  partnerReviewLabel: z.string().min(1).max(MAX_PARTNER_REVIEW_LABEL),
  /**
   * The `partner_spending` tab's name in the app (`PARTNER_TAB_LABEL`, default "Partner spending"). May contain the
   * partner's name: shown only to signed-in users, never logged, and never built into the web app's bundle.
   */
  partnerTabLabel: z.string().min(1).max(MAX_PARTNER_TAB_LABEL),
  /**
   * The `mfa_money` tab's three "owes" headers, columns E–G (`MFA_MONEY_OWES_HEADERS`; issue #40, ADR-0032): the
   * editor's field labels, the Who Paid picker and the split button all come from them. They name people: shown only
   * to signed-in users, never logged, never built into the web app's bundle.
   */
  mfaOwesHeaders: MfaOwesHeaders,
});
export type SyncStatus = z.infer<typeof SyncStatus>;

// ---------- Meta and rules ----------

export const TabMeta = z.strictObject({
  tabKey: TabKey,
  headers: z.array(z.string()),
  dateFormat: z.string(),
  /**
   * Category options (spending tabs): the Category column's Table dropdown in the sheet's order, or else the distinct
   * values of the tab's recent rows. Empty for calcio or when the sheet couldn't be read.
   */
  categories: z.array(z.string()),
  /** Method options (spending tabs): the Method column's dropdown, or else `CARD_ROUTES` methods for the tab + `Venmo`. */
  methods: z.array(z.string()),
  /**
   * Location options (calcio): the distinct Locations of rows dated in the past 365 days, most recently used first.
   * The column isn't a dropdown in the sheet, so the editor also lets the user type a new one. Empty for the spending
   * tabs or when the sheet couldn't be read.
   */
  locations: z.array(z.string()),
  /**
   * Period options of a `groceries` row (spending tabs, issue #43): the "Grocery stores tracked" tab's store names, in
   * the sheet's order. Empty for calcio and MFA money, when the tab isn't configured, or when it couldn't be read.
   */
  groceryStores: z.array(z.string()),
  /**
   * Period options (spending tabs): distinct values from that tab's rows dated in the past 365 days, most recently
   * used first. Empty for calcio and MFA money or when no recent values are available.
   */
  periods: z.array(z.string()),
});
export type TabMeta = z.infer<typeof TabMeta>;

export const TabsMeta = z.strictObject({ tabs: z.array(TabMeta) });
export type TabsMeta = z.infer<typeof TabsMeta>;

export const RulesResponse = z.strictObject({ rules: ParsingRules.nullable() });
export type RulesResponse = z.infer<typeof RulesResponse>;

/** Every stored version, newest first (at most `RULES_VERSIONS_LIMIT`). */
export const RULES_VERSIONS_LIMIT = 50;
export const RulesVersions = z.strictObject({ versions: z.array(ParsingRules).max(RULES_VERSIONS_LIMIT) });
export type RulesVersions = z.infer<typeof RulesVersions>;

export const PutRulesBody = z.strictObject({ text: ParsingRules.shape.text });
export type PutRulesBody = z.infer<typeof PutRulesBody>;
