/**
 * Plain-English text for API error codes and publish errors (ARCHITECTURE §5, DESIGN §10). Fixed text only: the
 * API's codes and value-free details are shown, never anything from an email or the sheet.
 */
import { PublishErrorCode } from '@budget-helper/contracts';
import { ApiRequestError, UnexpectedResponseError } from './client';

function minutes(seconds: number): string {
  const m = Math.max(1, Math.ceil(seconds / 60));
  return m === 1 ? '1 minute' : `${m} minutes`;
}

export function describeError(e: unknown): string {
  if (e instanceof UnexpectedResponseError) return 'The API answered in an unexpected shape. Reload the page.';
  if (!(e instanceof ApiRequestError)) return 'Could not reach the API. Is `pnpm dev:api` running?';
  switch (e.code) {
    case 'version_conflict':
      return 'This suggestion changed since you opened it (another tab or user). It has been reloaded: check it and try again.';
    case 'sheet_busy':
      return 'The sheet is busy with another publish. Nothing changed; try again in a moment.';
    case 'invalid_state':
      return "This suggestion can't do that in its current state. It has been reloaded.";
    case 'validation_failed':
      return "The API refused the change: some fields aren't valid.";
    case 'rate_limited':
      return e.retryAfterSeconds === undefined
        ? 'A sync ran recently. Try again in a few minutes.'
        : `A sync ran recently. Try again in ${minutes(e.retryAfterSeconds)}.`;
    case 'forbidden':
      return "You don't have permission to do that.";
    case 'unauthorized':
      return 'Your session ended. Sign in again.';
    case 'not_found':
      return 'Not found. It may have been removed.';
    default:
      return `Something went wrong (${e.code}).`;
  }
}

/** Like `describeError`, for refusals of an email action (Dismiss), which name the email instead of a suggestion. */
export function describeEmailError(e: unknown): string {
  if (isApiErrorCode(e, 'version_conflict')) {
    return 'This email changed since the list was loaded (a sync, or another tab). It has been reloaded: try again.';
  }
  if (isApiErrorCode(e, 'invalid_state')) {
    return "This email can't be dismissed: it is already dismissed, or it has suggestions to approve or reject.";
  }
  return describeError(e);
}

/** A refused "Add to budget" (`POST /emails/{id}/suggestion`), in plain words. */
export function describeAddError(e: unknown): string {
  if (isApiErrorCode(e, 'version_conflict')) {
    return 'This email changed since it was loaded (a sync, or another tab). It has been reloaded: try again.';
  }
  if (isApiErrorCode(e, 'invalid_state')) {
    return "This email can't be added: it was dismissed (maybe in another tab), or it already has a suggestion.";
  }
  return describeError(e);
}

const isApiErrorCode = (e: unknown, code: string) => e instanceof ApiRequestError && e.code === code;

const PUBLISH_ERRORS: Record<PublishErrorCode, string> = {
  schema_mismatch: "The tab's header row (A–F) doesn't match what the app expects. Nothing was written.",
  row_moved: 'The row picked for this reimbursement changed or moved. Pick the row again, then retry.',
  row_not_empty: 'The next empty row had something in it when the app went to write (typed in the sheet?). Retry.',
  row_out_of_range: 'The tab has no room at the bottom and rows could not be added. Add blank rows, then retry.',
  sheets_error: 'Google Sheets returned an error. Retry in a moment.',
  lease_lost: 'Publishing took too long and stopped before finishing. Retry.',
  internal: 'Something unexpected stopped the publish. Retry.',
};

/** `publishError` is a `PublishErrorCode`, optionally followed by `: <value-free detail>`. */
export function describePublishError(publishError: string | undefined): string {
  if (publishError === undefined) return 'Publishing failed.';
  const [code = '', ...rest] = publishError.split(':');
  const parsed = PublishErrorCode.safeParse(code.trim());
  const text = parsed.success ? PUBLISH_ERRORS[parsed.data] : 'Publishing failed.';
  const detail = rest.join(':').trim();
  return detail ? `${text} (${detail})` : text;
}
