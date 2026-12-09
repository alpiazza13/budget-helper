import { describe, expect, it } from 'vitest';
import { cardLast4s, splitList } from './private-values.js';

describe('splitList', () => {
  it('trims entries and drops blanks', () => {
    expect(splitList(' a , ,b,')).toEqual(['a', 'b']);
    expect(splitList(undefined)).toEqual([]);
  });
});

describe('cardLast4s', () => {
  it('returns the last-4s sorted by key, without repeats, skipping keys without four digits', () => {
    const routes = { 'wf:2222': {}, 'bofa:1111': {}, 'amex:2222': {}, 'bofa:*': {} };
    expect(cardLast4s({ CARD_ROUTES: JSON.stringify(routes) })).toEqual(['2222', '1111']);
  });

  it('is empty when CARD_ROUTES is missing or blank', () => {
    expect(cardLast4s({})).toEqual([]);
    expect(cardLast4s({ CARD_ROUTES: '  ' })).toEqual([]);
  });

  it('rejects invalid JSON without echoing it', () => {
    expect(() => cardLast4s({ CARD_ROUTES: '{1111' })).toThrow(/^CARD_ROUTES is not valid JSON[^1]*$/);
  });
});
