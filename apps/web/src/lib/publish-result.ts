import type { Suggestion } from '@budget-helper/contracts';
import { toast } from 'sonner';
import { describePublishError } from '../api/messages';
import type { TabLabels } from '../format';

/** A crashed publish leaves `publishing`; retry may resume it once its 2-minute lock expired (ADR-0020). */
export const PUBLISH_LEASE_MS = 2 * 60_000;

export function isStuckPublishing(s: Suggestion, now: number): boolean {
  return s.status === 'publishing' && now - Date.parse(s.updatedAt) > PUBLISH_LEASE_MS;
}

function rowsIn(s: Suggestion, state: 'done' | 'writing', labels: TabLabels): string[] {
  return s.opStatus.flatMap((st) => {
    const op = s.operations[st.index];
    return op && st.state === state && st.rowNumber !== undefined ? [`${labels[op.tabKey]} row ${st.rowNumber}`] : [];
  });
}

/** Where each finished operation went, e.g. "Spending row 214". */
export function writtenRows(s: Suggestion, labels: TabLabels): string[] {
  return rowsIn(s, 'done', labels);
}

/** Rows a stopped publish was writing when it failed: they may or may not be in the sheet. */
export function maybeWrittenRows(s: Suggestion, labels: TabLabels): string[] {
  return rowsIn(s, 'writing', labels);
}

/** Approve and retry answer 200 either way: say whether the rows were written or why not. */
export function announcePublishResult(s: Suggestion, labels: TabLabels): void {
  if (s.status === 'published') {
    const rows = writtenRows(s, labels);
    toast.success(rows.length > 0 ? `Published: ${rows.join(', ')}.` : 'Published.');
  } else if (s.status === 'publish_failed') {
    toast.error(`Not published. ${describePublishError(s.publishError)}`);
  } else {
    toast(`Still publishing. If it stays that way for 2 minutes, Retry appears.`);
  }
}
