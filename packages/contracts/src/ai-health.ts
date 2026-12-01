/**
 * AI health (item 7 before Stage 8, `feature-ai-health`): what the app records and says when AI calls fail or a limit
 * stops them. Everything here is value-free: error codes (`http_401`, `timeout`) and counts, never email content or a
 * provider's message. The wording lives here so the sync service (suggestion warnings), the Sync chip and Needs
 * attention say the same thing.
 */
import { z } from 'zod';
import { IsoDateTime } from './primitives.js';

/** A suggester error code such as `http_401`, `http_429`, `timeout`, `invalid_output`. Never a message. */
export const AiErrorCode = z.string().regex(/^[a-z0-9_]{1,40}$/);
export type AiErrorCode = z.infer<typeof AiErrorCode>;

/**
 * The last sync run with an AI problem (`SyncCursor.lastAiIssue`, returned by `GET /sync/status`). `failed`: some
 * suggester calls failed after their retry (`code` is the most serious one of the run: a key, credit or model problem
 * outranks a temporary one). `limit`: no call failed, but the run's or the day's AI call limit stopped some.
 * Set by a run with failures or a limit reached, cleared by a run that made AI calls with neither, and left as is by a
 * run that made no AI calls (owner decision D1).
 */
export const AiIssue = z.strictObject({
  at: IsoDateTime,
  kind: z.enum(['failed', 'limit']),
  /** `failed` only. */
  code: AiErrorCode.optional(),
  /** Suggester calls that failed after their retry in that run. */
  failures: z.number().int().min(0),
  /** Suggester calls skipped in that run because a limit was reached. */
  skipped: z.number().int().min(0),
  /** Which limit was reached first, if any. */
  limit: z.enum(['run', 'day']).optional(),
});
export type AiIssue = z.infer<typeof AiIssue>;

/**
 * Why a stored `unparsed` email has no suggestion (`SourceEmail.noSuggestion`), so Needs attention can say so:
 * `not_budget` (the AI judged it not budget-related), `ai_off` (`SUGGESTER=off`/`fake`: no AI was asked),
 * `account_security` (never sent to the AI), `ai_limit` (an AI call limit was reached), `ai_failed` (the AI call
 * failed; `aiCode` says how), `processing_error` (processing failed after the fetch). Absent on emails stored before
 * this field existed. Kept after "Add to budget" (the email is then `suggested`), as a record of why sync made none.
 */
export const NoSuggestionReason = z.enum([
  'not_budget',
  'ai_off',
  'account_security',
  'ai_limit',
  'ai_failed',
  'processing_error',
]);
export type NoSuggestionReason = z.infer<typeof NoSuggestionReason>;

export const NoSuggestion = z.strictObject({
  reason: NoSuggestionReason,
  /** `ai_failed` only. */
  aiCode: AiErrorCode.optional(),
});
export type NoSuggestion = z.infer<typeof NoSuggestion>;

/** Codes that won't clear by themselves: the key, the account's credit or limits, or the model ID need fixing. */
const ACTION_CODES = new Set(['http_400', 'http_401', 'http_403', 'http_404']);

/** Whether a code needs the owner to fix something (RUNBOOK), rather than clearing by itself. */
export function aiCodeNeedsAction(code: string | undefined): boolean {
  return code !== undefined && ACTION_CODES.has(code);
}

/** Of two codes seen in one run, the one to report: one that needs action wins; otherwise the later one. */
export function moreSeriousAiCode(earlier: string | undefined, later: string): string {
  if (earlier !== undefined && aiCodeNeedsAction(earlier) && !aiCodeNeedsAction(later)) return earlier;
  return later;
}

/** The cause of a failed AI call, in plain words (a phrase, no capital or full stop). */
export function aiFailureCause(code: string | undefined): string {
  switch (code) {
    case 'http_401':
      return 'the API key was rejected (expired or revoked)';
    case 'http_403':
      return 'the API key isn’t allowed to do this (check the workspace)';
    case 'http_400':
      return 'check the Anthropic credit balance and the workspace’s spend limit';
    case 'http_404':
      return 'the model ID wasn’t found (ANTHROPIC_MODEL_ID)';
    default:
      return `an error that usually clears by itself (${code ?? 'unknown'})`;
  }
}

/** One sentence for the Sync chip and the banner. */
export function aiIssueSentence(issue: AiIssue): string {
  if (issue.kind === 'limit') {
    return issue.limit === 'run'
      ? 'The per-run AI call limit was reached: the rest got placeholders or wait in Needs attention.'
      : 'The daily AI call limit was reached: the rest got placeholders or wait in Needs attention. It resets at ' +
          'midnight (New York).';
  }
  if (aiCodeNeedsAction(issue.code)) return `AI unavailable: ${aiFailureCause(issue.code)}. See RUNBOOK.`;
  return `${String(issue.failures)} AI call(s) failed in a sync: ${aiFailureCause(issue.code)}.`;
}

/** The warning on a card or Venmo suggestion whose AI call failed (a `needs_review` message, at most 500 chars). */
export function aiUnavailableWarningMessage(code: string | undefined): string {
  return `the AI could not suggest a description or category, so these are placeholders: ${aiFailureCause(code)}`;
}

/** The same for a calcio log whose AI call failed (Stage 5c): the row holds the send date and the whole text. */
export function aiUnavailableCalcioWarningMessage(code: string | undefined): string {
  return `the AI could not read this log, so the date, duration and notes are placeholders: ${aiFailureCause(code)}`;
}
