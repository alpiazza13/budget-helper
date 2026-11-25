/**
 * Trashing a suggestion's source emails once everything from them is resolved (DESIGN §11), after a publish or a
 * reject. Best effort: a failure is logged and the action that triggered it still succeeds (the email stays in the
 * inbox, and a later publish/reject of a sibling suggestion tries again).
 */
import type { SourceEmail, Suggestion } from '@budget-helper/contracts';
import { allSuggestionsResolved } from '@budget-helper/domain';
import type { MailPort } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import { VersionConflictError, type Clock, type EmailsRepo, type SuggestionsRepo } from './ports/persistence.js';
import { describeError } from './sync-service.js';

export interface TrashDeps {
  emails: EmailsRepo;
  suggestions: Pick<SuggestionsRepo, 'get'>;
  mail: Pick<MailPort, 'trash'>;
  clock: Clock;
  logger: Logger;
}

/**
 * For each source message of `resolved` (just published or rejected): trash it if it is a stored `suggested` email
 * not yet trashed and every suggestion linked to it is resolved. A missing email (sync gave up on storing it after
 * creating the suggestion, RUNBOOK) or a missing linked suggestion is skipped.
 */
export async function trashResolvedEmails(deps: TrashDeps, resolved: Suggestion): Promise<void> {
  for (const messageId of resolved.sourceMessageIds) {
    try {
      await trashIfResolved(deps, messageId, resolved);
    } catch (e) {
      deps.logger.warn('email.trash_failed', { messageId, error: describeError(e) });
    }
  }
}

async function trashIfResolved(deps: TrashDeps, messageId: string, resolved: Suggestion): Promise<void> {
  const { emails, suggestions, mail, clock, logger } = deps;
  const email = await emails.get(messageId);
  if (email === undefined) {
    logger.warn('email.trash_skipped', { messageId, reason: 'email_not_stored' });
    return;
  }
  if (email.resolved !== undefined || email.disposition !== 'suggested') return;
  const statuses: Suggestion['status'][] = [];
  for (const id of email.suggestionIds) {
    const s = id === resolved.id ? resolved : await suggestions.get(id);
    if (s === undefined) {
      logger.warn('email.trash_skipped', { messageId, reason: 'suggestion_missing' });
      return;
    }
    statuses.push(s.status);
  }
  if (!allSuggestionsResolved(statuses)) return;

  const result = await mail.trash(messageId);
  if (result === 'disabled') {
    logger.info('email.would_trash', { messageId });
    return;
  }
  if (result === 'not_found') {
    logger.warn('email.trash_skipped', { messageId, reason: 'gone_from_gmail' });
    return;
  }
  logger.info('email.trashed', { messageId });
  await markTrashed(emails, email, clock.now().toISOString());
}

/** Set `resolved`, re-reading once if sync or a dismiss updated the email meanwhile. */
async function markTrashed(emails: EmailsRepo, email: SourceEmail, at: string): Promise<void> {
  const resolved = { at, action: 'trash' as const };
  try {
    await emails.update({ ...email, resolved }, email.version);
  } catch (e) {
    if (!(e instanceof VersionConflictError)) throw e;
    const fresh = await emails.get(email.messageId);
    if (fresh && fresh.resolved === undefined) await emails.update({ ...fresh, resolved }, fresh.version);
  }
}
