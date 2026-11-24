/** Email trashing rules (DESIGN §11, ADR-0010). Pure; the services do the trashing. */
import type { SuggestionStatus } from '@budget-helper/contracts';

const RESOLVED: ReadonlySet<SuggestionStatus> = new Set(['published', 'rejected']);

/** A `suggested` email may be trashed once every suggestion linked to it is published or rejected. */
export function allSuggestionsResolved(statuses: readonly SuggestionStatus[]): boolean {
  return statuses.length > 0 && statuses.every((s) => RESOLVED.has(s));
}
