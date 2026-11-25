/**
 * Starts a sync run without waiting for it ("Sync now", `POST /sync`). Locally the API runs it in-process in the
 * background; on AWS it is an asynchronous invoke of the sync Lambda (ARCHITECTURE §1). Resolves once the run has
 * been handed off, not when it finishes.
 */
export interface SyncTrigger {
  start(runId: string): Promise<void>;
}
