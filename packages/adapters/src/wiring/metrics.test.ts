import { describe, expect, it } from 'vitest';
import { SYNC_SUCCESS_METRIC, syncSucceeded, syncSuccessMetricLine } from './metrics.js';

describe('sync success metric', () => {
  it('counts only a completed run that advanced the cursor', () => {
    expect(syncSucceeded({ outcome: 'completed', cursorAdvanced: true })).toBe(true);
    expect(syncSucceeded({ outcome: 'completed', cursorAdvanced: false })).toBe(false);
    expect(syncSucceeded({ outcome: 'locked', cursorAdvanced: false })).toBe(false);
    expect(syncSucceeded({ outcome: 'not_initialized', cursorAdvanced: false })).toBe(false);
  });

  it('is one Embedded Metric Format object with the value at the top level', () => {
    const line = JSON.parse(syncSuccessMetricLine(new Date('2026-12-02T15:00:00Z'))) as Record<string, unknown>;
    expect(line).toEqual({
      _aws: {
        Timestamp: Date.parse('2026-12-02T15:00:00Z'),
        CloudWatchMetrics: [
          { Namespace: 'BudgetHelper', Dimensions: [[]], Metrics: [{ Name: 'SyncSucceeded', Unit: 'Count' }] },
        ],
      },
      SyncSucceeded: 1,
    });
    expect(SYNC_SUCCESS_METRIC.name).toBe('SyncSucceeded');
  });
});
