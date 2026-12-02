/**
 * The sync Lambda's one custom metric (Stage 9a, ARCHITECTURE §9): `SyncSucceeded` = 1 for a run that completed and
 * advanced the cursor (the same moment `lastSuccessAt` is written). The `Ops` alarm fires when its 2-hour sum is below 1,
 * with missing data counted as breaching, so a stopped schedule, a failing run or a held cursor all alert.
 *
 * Written as a CloudWatch Embedded Metric Format log line (one JSON object on stdout), so no API call or permission is
 * needed: CloudWatch Logs extracts the metric. Shared with `infra/` so the alarm and the line can't drift apart.
 */
import type { SyncSummary } from '@budget-helper/app-services';

export const SYNC_SUCCESS_METRIC = { namespace: 'BudgetHelper', name: 'SyncSucceeded' } as const;

/** True for a run the staleness alarm should count. */
export function syncSucceeded(summary: Pick<SyncSummary, 'outcome' | 'cursorAdvanced'>): boolean {
  return summary.outcome === 'completed' && summary.cursorAdvanced;
}

/** The EMF line for one successful run, at `now`. No dimensions: one series for the app. */
export function syncSuccessMetricLine(now: Date): string {
  return JSON.stringify({
    _aws: {
      Timestamp: now.getTime(),
      CloudWatchMetrics: [
        {
          Namespace: SYNC_SUCCESS_METRIC.namespace,
          Dimensions: [[]],
          Metrics: [{ Name: SYNC_SUCCESS_METRIC.name, Unit: 'Count' }],
        },
      ],
    },
    [SYNC_SUCCESS_METRIC.name]: 1,
  });
}
