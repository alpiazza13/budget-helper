import type { ErrorCode } from '@budget-helper/contracts';

/** The codes a review or publish action can be refused with; the API maps each to an HTTP status. */
export type ServiceErrorCode = Extract<
  ErrorCode,
  'not_found' | 'version_conflict' | 'invalid_state' | 'validation_failed' | 'sheet_busy' | 'rate_limited'
>;

/**
 * An action was refused and nothing changed. `message` is fixed text and `details` holds codes and numbers only,
 * never email or row content, so both can go back to the client and into logs.
 */
export class ServiceError extends Error {
  override readonly name = 'ServiceError';
  constructor(
    readonly code: ServiceErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ServiceError('not_found', `No such ${what}.`);
export const versionConflict = () =>
  new ServiceError('version_conflict', 'It was changed by someone else: reload and try again.');
/** The suggestion's status doesn't allow the action, e.g. `A published suggestion can’t be rejected.` */
export const invalidState = (status: string, verb: string) =>
  new ServiceError('invalid_state', `A ${status} suggestion can’t be ${verb}.`, { status });
