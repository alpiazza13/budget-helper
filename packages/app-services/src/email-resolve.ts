/**
 * Resolving a suggestion's source emails once everything from them is resolved (DESIGN §11), after a publish or a
 * reject. What "resolve" does in Gmail (nothing, label, trash) is the adapter's business (`MailPort.resolve`); this
 * only decides WHICH emails are done, identically in every mode. Best effort: a failure is logged and the action that
 * triggered it still succeeds (the email stays as it is, and a later publish/reject of a sibling suggestion tries
 * again).
 */
import type { SourceEmail, Suggestion } from '@budget-helper/contracts';
import { allSuggestionsResolved } from '@budget-helper/domain';
import type { MailPort, ResolveResult } from './ports/google.js';
import type { Logger } from './ports/logger.js';
import { VersionConflictError, type Clock, type EmailsRepo, type SuggestionsRepo } from './ports/persistence.js';
import { describeError } from './sync-service.js';

export interface ResolveDeps {
  emails: EmailsRepo;
  suggestions: Pick<SuggestionsRepo, 'get'>;
  mail: Pick<MailPort, 'resolve'>;
  clock: Clock;
  logger: Logger;
}

/**
 * For each source message of `resolved` (just published or rejected): resolve it if it is a stored `suggested` email
 * not yet resolved (`resolved` absent: the one "already done" check for every action, so an email labeled earlier is
 * never trashed after a switch to `trash`) and every suggestion linked to it is published or rejected. A missing
 * email (sync gave up on storing it after creating the suggestion, RUNBOOK) or a missing linked suggestion is skipped.
 */
export async function resolveSourceEmails(deps: ResolveDeps, resolved: Suggestion): Promise<void> {
  for (const messageId of resolved.sourceMessageIds) {
    try {
      await resolveIfDone(deps, messageId, resolved);
    } catch (e) {
      deps.logger.warn('email.resolve_failed', { messageId, error: describeError(e) });
    }
  }
}

async function resolveIfDone(deps: ResolveDeps, messageId: string, resolved: Suggestion): Promise<void> {
  const { emails, suggestions, mail, clock, logger } = deps;
  const email = await emails.get(messageId);
  if (email === undefined) {
    logger.warn('email.resolve_skipped', { messageId, reason: 'email_not_stored' });
    return;
  }
  if (email.resolved !== undefined || email.disposition !== 'suggested') return;
  const statuses: Suggestion['status'][] = [];
  for (const id of email.suggestionIds) {
    const s = id === resolved.id ? resolved : await suggestions.get(id);
    if (s === undefined) {
      logger.warn('email.resolve_skipped', { messageId, reason: 'suggestion_missing' });
      return;
    }
    statuses.push(s.status);
  }
  if (!allSuggestionsResolved(statuses)) return;

  const result = await mail.resolve(messageId);
  const resolution = logResolveResult(logger, messageId, result, clock.now().toISOString());
  if (resolution) await markResolved(emails, email, resolution);
}

/**
 * Log what `resolve` did (`email.resolved {action}`, `email.would_resolve` under `none`, `email.resolve_skipped` for a
 * message gone from Gmail) and return the record to store, if any. Shared by publish/reject and Dismiss.
 */
export function logResolveResult(
  logger: Logger,
  messageId: string,
  result: ResolveResult,
  at: string,
): SourceEmail['resolved'] {
  switch (result.status) {
    case 'disabled':
      logger.info('email.would_resolve', { messageId });
      return undefined;
    case 'not_found':
      logger.warn('email.resolve_skipped', { messageId, reason: 'gone_from_gmail' });
      return undefined;
    case 'resolved':
      logger.info('email.resolved', { messageId, action: result.action });
      return { at, action: result.action };
  }
}

/** Set `resolved`, re-reading once if sync or a dismiss updated the email meanwhile. */
async function markResolved(
  emails: EmailsRepo,
  email: SourceEmail,
  resolved: NonNullable<SourceEmail['resolved']>,
): Promise<void> {
  try {
    await emails.update({ ...email, resolved }, email.version);
  } catch (e) {
    if (!(e instanceof VersionConflictError)) throw e;
    const fresh = await emails.get(email.messageId);
    if (fresh && fresh.resolved === undefined) await emails.update({ ...fresh, resolved }, fresh.version);
  }
}
