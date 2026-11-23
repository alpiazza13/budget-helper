/**
 * Blob keys are `/`-separated relative paths made of safe segments, e.g. `emails/<messageId>/body.html`
 * (ARCHITECTURE §4). Validating them keeps the filesystem store inside its directory and S3 keys predictable.
 */
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export class InvalidBlobKeyError extends Error {
  override readonly name = 'InvalidBlobKeyError';
  constructor() {
    super('invalid blob key');
  }
}

export function assertBlobKey(key: string): void {
  if (key.length === 0 || key.length > 512) throw new InvalidBlobKeyError();
  for (const segment of key.split('/')) {
    // SEGMENT can't start with '.', which rules out '.' and '..'.
    if (!SEGMENT.test(segment)) throw new InvalidBlobKeyError();
  }
}

/** The key layout lives in app-services, which writes the blobs during sync. */
export { emailBlobKeys } from '@budget-helper/app-services';
