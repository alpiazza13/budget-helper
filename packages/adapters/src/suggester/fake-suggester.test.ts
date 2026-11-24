import { describe, expect, it } from 'vitest';
import { FAKE_CATEGORY, FakeSuggester } from './fake-suggester.js';

const s = new FakeSuggester();

describe('FakeSuggester', () => {
  it('uses the merchant text or the Venmo note as the description', async () => {
    const card = await s.enrichPurchase({
      source: 'card',
      tabKey: 'spending',
      issuer: 'wellsfargo',
      merchantRaw: '  CORNER   DELI ',
      amountCents: 100,
      date: '2026-11-20',
    });
    expect(card).toEqual({ description: 'CORNER DELI', category: FAKE_CATEGORY, confidence: 0.5 });
    const venmo = await s.enrichPurchase({
      source: 'venmo',
      tabKey: 'spending',
      direction: 'paid',
      counterparty: 'friend',
      note: '',
      amountCents: 100,
      date: '2026-11-20',
    });
    expect(venmo.description).toBe('Venmo');
  });

  it('records `fake` by default and `off` for AI-off production, and never counts as AI', () => {
    expect(new FakeSuggester().modelId).toBe('fake');
    expect(new FakeSuggester('off').modelId).toBe('off');
    // Sync skips the AI limits for suggesters with usesAi false: only safe because this one makes no AI calls.
    expect(new FakeSuggester('off').usesAi).toBe(false);
  });

  it('answers "not budget-related" to every fallback, so unparsed mail keeps waiting in Needs attention', async () => {
    expect(await s.fallbackExtract()).toEqual({ relevant: false, confidence: 0 });
  });

  it('caps long text at the cell limit', async () => {
    const out = await s.extractCalcio({
      text: 'x'.repeat(900),
      sentAt: '2026-11-09T00:14:25.000Z',
      sentDate: '2026-11-08',
    });
    expect(out).toMatchObject({ date: '2026-11-08', durationMinutes: 0, teamOrEvent: '' });
    expect(out.notes).toHaveLength(500);
  });
});
