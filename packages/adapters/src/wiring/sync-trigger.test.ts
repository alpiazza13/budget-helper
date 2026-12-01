import type { InvokeCommand } from '@aws-sdk/client-lambda';
import type { SyncService, SyncSummary } from '@budget-helper/app-services';
import { describe, expect, it } from 'vitest';
import { InProcessSyncTrigger, LambdaSyncTrigger } from './sync-trigger.js';

const lines: { event: string; fields?: unknown }[] = [];
const logger = {
  info: (event: string, fields?: unknown) => lines.push({ event, fields }),
  warn: (event: string, fields?: unknown) => lines.push({ event, fields }),
  error: (event: string, fields?: unknown) => lines.push({ event, fields }),
};

describe('InProcessSyncTrigger', () => {
  it('returns at once and logs the run summary when it finishes', async () => {
    let finish: (s: SyncSummary) => void = () => undefined;
    const service = { run: () => new Promise<SyncSummary>((r) => (finish = r)) } as unknown as SyncService;
    const trigger = new InProcessSyncTrigger(() => service, logger);
    await trigger.start('RUN1');
    expect(lines).toEqual([]);
    finish({
      outcome: 'completed',
      stored: 2,
      suggestionsCreated: 1,
      notStored: 0,
      cursorAdvanced: true,
      aiCalls: 2,
      aiFailures: 2,
      aiFailureCode: 'http_401',
    } as SyncSummary);
    await trigger.running;
    expect(lines.at(-1)).toEqual({
      event: 'sync.run.finished',
      fields: {
        runId: 'RUN1',
        outcome: 'completed',
        stored: 2,
        suggestionsCreated: 1,
        notStored: 0,
        cursorAdvanced: true,
        // AI health (item 7 before Stage 8); `aiLimit` only when a limit was reached.
        aiCalls: 2,
        aiFailures: 2,
        aiFailureCode: 'http_401',
      },
    });
  });

  it('a failing run is logged by error name only, never thrown at the caller', async () => {
    const service = { run: () => Promise.reject(new TypeError('secret detail')) } as unknown as SyncService;
    const trigger = new InProcessSyncTrigger(() => service, logger);
    await trigger.start('RUN2');
    await trigger.running;
    expect(lines.at(-1)).toEqual({ event: 'sync.run.failed', fields: { runId: 'RUN2', error: 'TypeError' } });
  });
});

describe('LambdaSyncTrigger', () => {
  it('invokes the function asynchronously with the run ID', async () => {
    const sent: InvokeCommand[] = [];
    const client = {
      send: (cmd: InvokeCommand) => {
        sent.push(cmd);
        return Promise.resolve({ StatusCode: 202 });
      },
    };
    await new LambdaSyncTrigger(client as never, 'bh-sync').start('RUN3');
    const input = sent[0]?.input;
    expect(input?.FunctionName).toBe('bh-sync');
    expect(input?.InvocationType).toBe('Event');
    expect(JSON.parse(new TextDecoder().decode(input?.Payload as Uint8Array))).toEqual({ runId: 'RUN3' });
  });

  it('anything but 202 is an error', async () => {
    const client = { send: () => Promise.resolve({ StatusCode: 200 }) };
    await expect(new LambdaSyncTrigger(client as never, 'f').start('R')).rejects.toThrow('not 202');
  });
});
