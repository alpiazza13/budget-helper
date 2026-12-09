/**
 * Reading and updating a suggestion for a review or publish action, with the repo's errors turned into the
 * `ServiceError`s the API answers with. Shared by ReviewService and PublishService.
 */
import type { Suggestion } from '@budget-helper/contracts';
import { NotFoundError, VersionConflictError, type SuggestionsRepo } from './ports/persistence.js';
import { notFound, versionConflict } from './service-error.js';

/** The suggestion, or `not_found`. */
export async function getSuggestion(repo: SuggestionsRepo, id: string): Promise<Suggestion> {
  const s = await repo.get(id);
  if (s === undefined) throw notFound('suggestion');
  return s;
}

/** The suggestion at the version the client saw, or `not_found` / `version_conflict`. */
export async function loadSuggestion(repo: SuggestionsRepo, id: string, version: number): Promise<Suggestion> {
  const s = await getSuggestion(repo, id);
  if (s.version !== version) throw versionConflict();
  return s;
}

/** Store `next` if the stored item is still at `expectedVersion`; `version_conflict` or `not_found` otherwise. */
export async function updateSuggestion(
  repo: SuggestionsRepo,
  next: Suggestion,
  expectedVersion: number,
): Promise<Suggestion> {
  try {
    return await repo.update(next, expectedVersion);
  } catch (e) {
    if (e instanceof VersionConflictError) throw versionConflict();
    if (e instanceof NotFoundError) throw notFound('suggestion');
    throw e;
  }
}
