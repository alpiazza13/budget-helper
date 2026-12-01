import { describe, expect, it } from 'vitest';
import {
  AiIssue,
  aiCodeNeedsAction,
  aiFailureCause,
  aiIssueSentence,
  aiUnavailableWarningMessage,
  moreSeriousAiCode,
  NoSuggestion,
  SourceEmail,
  SyncCursor,
} from './index.js';

const at = '2026-12-01T14:00:00.000Z';

describe('AiIssue', () => {
  it('accepts codes and counts only', () => {
    expect(AiIssue.safeParse({ at, kind: 'failed', code: 'http_401', failures: 3, skipped: 0 }).success).toBe(true);
    expect(AiIssue.safeParse({ at, kind: 'limit', failures: 0, skipped: 4, limit: 'day' }).success).toBe(true);
  });

  it('refuses a code that is not a bare code (a message, an address)', () => {
    for (const code of ['Invalid API key sk-ant-…', 'you@example.com', 'HTTP_401', '']) {
      expect(AiIssue.safeParse({ at, kind: 'failed', code, failures: 1, skipped: 0 }).success).toBe(false);
    }
  });

  it('refuses unknown fields', () => {
    expect(AiIssue.safeParse({ at, kind: 'failed', failures: 1, skipped: 0, message: 'x' }).success).toBe(false);
  });
});

describe('additive fields (no schema bump)', () => {
  it('a cursor and an email without them still parse, and with them parse too', () => {
    expect(SyncCursor.safeParse({ historyId: '1' }).success).toBe(true);
    expect(
      SyncCursor.safeParse({
        historyId: '1',
        lastAiIssue: { at, kind: 'failed', code: 'timeout', failures: 1, skipped: 0 },
      }).success,
    ).toBe(true);
    const email = {
      messageId: 'm1',
      from: 'you@example.com',
      subject: 's',
      internalDate: 0,
      disposition: 'unparsed',
      suggestionIds: [],
      version: 0,
      ingestedAt: at,
    };
    expect(SourceEmail.safeParse(email).success).toBe(true);
    expect(SourceEmail.safeParse({ ...email, noSuggestion: { reason: 'ai_failed', aiCode: 'http_401' } }).success).toBe(
      true,
    );
    expect(NoSuggestion.safeParse({ reason: 'gone' }).success).toBe(false);
  });
});

describe('wording', () => {
  it('names the cause per code', () => {
    expect(aiFailureCause('http_401')).toBe('the API key was rejected (expired or revoked)');
    expect(aiFailureCause('http_400')).toMatch(/credit balance.*spend limit/);
    expect(aiFailureCause('http_403')).toMatch(/workspace/);
    expect(aiFailureCause('http_404')).toMatch(/ANTHROPIC_MODEL_ID/);
    expect(aiFailureCause('http_429')).toBe('an error that usually clears by itself (http_429)');
    expect(aiFailureCause(undefined)).toMatch(/unknown/);
  });

  it('only key, credit and model problems need action', () => {
    expect(['http_400', 'http_401', 'http_403', 'http_404'].every(aiCodeNeedsAction)).toBe(true);
    expect(['http_429', 'http_529', 'timeout', 'invalid_output'].some(aiCodeNeedsAction)).toBe(false);
    expect(aiCodeNeedsAction(undefined)).toBe(false);
  });

  it('keeps the code that needs action over a later temporary one', () => {
    expect(moreSeriousAiCode('http_401', 'http_429')).toBe('http_401');
    expect(moreSeriousAiCode('http_429', 'http_401')).toBe('http_401');
    expect(moreSeriousAiCode('timeout', 'http_429')).toBe('http_429');
    expect(moreSeriousAiCode(undefined, 'timeout')).toBe('timeout');
  });

  it('builds the chip sentence per case', () => {
    expect(aiIssueSentence({ at, kind: 'failed', code: 'http_401', failures: 3, skipped: 0 })).toBe(
      'AI unavailable: the API key was rejected (expired or revoked). See RUNBOOK.',
    );
    expect(aiIssueSentence({ at, kind: 'failed', code: 'http_429', failures: 2, skipped: 0 })).toBe(
      '2 AI call(s) failed in the last sync: an error that usually clears by itself (http_429).',
    );
    expect(aiIssueSentence({ at, kind: 'limit', failures: 0, skipped: 5, limit: 'day' })).toMatch(
      /daily AI call limit.*midnight/,
    );
    expect(aiIssueSentence({ at, kind: 'limit', failures: 0, skipped: 5, limit: 'run' })).toMatch(/per-run/);
  });

  it('names the reason in the placeholder warning', () => {
    const m = aiUnavailableWarningMessage('http_401');
    expect(m).toBe(
      'the AI could not suggest a description or category, so these are placeholders: the API key was rejected ' +
        '(expired or revoked)',
    );
    expect(m.length).toBeLessThanOrEqual(500);
  });
});
