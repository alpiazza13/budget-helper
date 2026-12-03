import { describe, expect, it } from 'vitest';
import { describeConcurrency, functionNamesFrom, syncLeaseHeld } from './lambdas-cli.js';

describe('lambdas CLI helpers', () => {
  it('reads both function names from the App stack outputs', () => {
    expect(
      functionNamesFrom([
        { OutputKey: 'AppUrl', OutputValue: 'https://x' },
        { OutputKey: 'SyncFunctionName', OutputValue: 'sync-fn' },
        { OutputKey: 'ApiFunctionName', OutputValue: 'api-fn' },
      ]),
    ).toEqual({ sync: 'sync-fn', api: 'api-fn' });
  });

  it('names a missing output without printing any value', () => {
    expect(() => functionNamesFrom([{ OutputKey: 'SyncFunctionName', OutputValue: 'sync-fn' }])).toThrow(
      'BudgetHelper-App has no ApiFunctionName output (deployed?)',
    );
  });

  it('reads reserved concurrency as stopped (0), running (unset) or limited (anything else)', () => {
    expect(describeConcurrency(0)).toBe('stopped');
    expect(describeConcurrency(undefined)).toBe('running');
    expect(describeConcurrency(2)).toBe('limited');
  });

  it('treats only an unexpired lock#sync lease as a run in progress', () => {
    expect(syncLeaseHeld(undefined, 1000)).toBe(false);
    expect(syncLeaseHeld({ expiresAt: 999 }, 1000)).toBe(false);
    expect(syncLeaseHeld({ expiresAt: 1000 }, 1000)).toBe(false);
    expect(syncLeaseHeld({ expiresAt: 1001 }, 1000)).toBe(true);
    expect(syncLeaseHeld({ expiresAt: '2000' }, 1000)).toBe(false);
  });
});
