import { describe, expect, it } from 'vitest';
import { jsonLogger, withFields } from './logger.js';

describe('jsonLogger', () => {
  it('writes one JSON line per event, with the added fields, and fields cannot overwrite level/time/event', () => {
    const lines: string[] = [];
    const log = withFields(
      jsonLogger((l) => lines.push(l)),
      { requestId: 'r1' },
    );
    log.warn('api.example', { count: 2, event: 'spoofed', level: 'info', requestId: 'spoofed' });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(parsed).toMatchObject({ level: 'warn', event: 'api.example', requestId: 'r1', count: 2 });
    expect(parsed.time).toEqual(expect.any(String));
  });
});
