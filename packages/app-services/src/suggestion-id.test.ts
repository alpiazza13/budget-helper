import { Ulid } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { manualSuggestionIdFor, suggestionIdFor } from './suggestion-id.js';

const at = Date.UTC(2026, 10, 20, 20);

describe('suggestionIdFor', () => {
  it('is a valid ULID, the same for the same message and event', () => {
    const id = suggestionIdFor('18c2f0a1b2c3d4e5', 0, at);
    expect(Ulid.safeParse(id).success).toBe(true);
    expect(suggestionIdFor('18c2f0a1b2c3d4e5', 0, at)).toBe(id);
  });
  it('differs by message and by event index', () => {
    const ids = new Set(
      Array.from({ length: 2000 }, (_, i) => suggestionIdFor(`m${String(i % 1000)}`, i < 1000 ? 0 : 1, at)),
    );
    expect(ids.size).toBe(2000);
  });
  it('sorts by the message’s receive time', () => {
    expect(suggestionIdFor('b', 0, at) < suggestionIdFor('a', 0, at + 1)).toBe(true);
  });
});

describe('manualSuggestionIdFor', () => {
  it('is a valid ULID, stable per message, and never one of sync’s IDs for that message', () => {
    const id = manualSuggestionIdFor('18c2f0a1b2c3d4e5', at);
    expect(Ulid.safeParse(id).success).toBe(true);
    expect(manualSuggestionIdFor('18c2f0a1b2c3d4e5', at)).toBe(id);
    expect(manualSuggestionIdFor('18c2f0a1b2c3d4e6', at)).not.toBe(id);
    for (let i = 0; i < 10; i++) expect(suggestionIdFor('18c2f0a1b2c3d4e5', i, at)).not.toBe(id);
  });
});
