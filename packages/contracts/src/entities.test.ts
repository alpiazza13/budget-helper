import { describe, expect, it } from 'vitest';
import {
  AppliedMigration,
  MAX_RULES_BYTES,
  MemoryEntry,
  MemoryKey,
  ParsingRules,
  User,
  utf8Length,
} from './entities.js';

const AT = '2026-11-22T15:00:00.000Z';

describe('User', () => {
  it('lowercases the email', () => {
    const u = User.parse({ email: 'You@Example.com', permissions: ['read'], createdAt: AT, addedBy: 'cli' });
    expect(u.email).toBe('you@example.com');
  });

  it('rejects empty or repeated permissions', () => {
    const base = { email: 'you@example.com', createdAt: AT, addedBy: 'cli' };
    expect(User.safeParse({ ...base, permissions: [] }).success).toBe(false);
    expect(User.safeParse({ ...base, permissions: ['read', 'read'] }).success).toBe(false);
    expect(User.safeParse({ ...base, permissions: ['owner'] }).success).toBe(false);
  });
});

describe('MemoryKey / MemoryEntry', () => {
  it('accepts only the two key families', () => {
    expect(MemoryKey.safeParse('merchant#joes pizza').success).toBe(true);
    expect(MemoryKey.safeParse('calcio-team#rangers').success).toBe(true);
    expect(MemoryKey.safeParse('merchant#').success).toBe(false);
    expect(MemoryKey.safeParse('other#x').success).toBe(false);
  });

  it('accepts a spending or calcio row', () => {
    const base = { key: 'merchant#cafe', at: AT, tabKey: 'spending', suggestionId: '01JD0000000000000000000000' };
    const row = { date: '2026-11-20', description: 'Coffee', category: 'Food', method: 'Card', priceCents: 450 };
    expect(MemoryEntry.safeParse({ ...base, row }).success).toBe(true);
    expect(MemoryEntry.safeParse({ ...base, row: { ...row, priceCents: 4.5 } }).success).toBe(false);
  });

  it('requires the row to match the tab', () => {
    const base = { key: 'calcio-team#rangers', at: AT, suggestionId: '01JD0000000000000000000000' };
    const spending = { date: '2026-11-20', description: 'Coffee', category: 'Food', method: 'Card', priceCents: 450 };
    const calcio = { date: '2026-11-20', durationMinutes: 45, location: 'Field 1', priceCents: 0, notes: '' };
    expect(MemoryEntry.safeParse({ ...base, tabKey: 'calcio', row: calcio }).success).toBe(true);
    expect(MemoryEntry.safeParse({ ...base, tabKey: 'partner_spending', row: spending }).success).toBe(true);
    expect(MemoryEntry.safeParse({ ...base, tabKey: 'spending', row: calcio }).success).toBe(false);
    expect(MemoryEntry.safeParse({ ...base, tabKey: 'calcio', row: spending }).success).toBe(false);
  });
});

describe('timestamps', () => {
  it('require millisecond precision so string order is time order', () => {
    const base = { email: 'you@example.com', permissions: ['read'], addedBy: 'cli' };
    expect(User.safeParse({ ...base, createdAt: '2026-11-22T10:00:00.000Z' }).success).toBe(true);
    expect(User.safeParse({ ...base, createdAt: '2026-11-22T10:00:00Z' }).success).toBe(false);
    expect(User.safeParse({ ...base, createdAt: '2026-11-22T10:00:00.5Z' }).success).toBe(false);
  });
});

describe('utf8Length', () => {
  it.each([
    ['', 0],
    ['abc', 3],
    ['héllo', 6],
    ['€', 3],
    ['😀', 4],
    ['a😀é€', 10],
  ])('%j is %i bytes', (s, bytes) => {
    expect(utf8Length(s)).toBe(bytes);
  });
});

describe('ParsingRules', () => {
  it('caps the text in UTF-8 bytes, not characters', () => {
    const base = { ruleset: 'default', version: 1, createdBy: 'cli', createdAt: AT, active: true };
    expect(ParsingRules.safeParse({ ...base, text: 'a'.repeat(MAX_RULES_BYTES) }).success).toBe(true);
    // 4-byte characters: under the limit in characters, over it in bytes.
    expect(ParsingRules.safeParse({ ...base, text: '😀'.repeat(MAX_RULES_BYTES / 2) }).success).toBe(false);
  });
});

describe('AppliedMigration', () => {
  it('requires NNNN-kebab ids', () => {
    expect(AppliedMigration.safeParse({ id: '0001-backfill-to', appliedAt: AT }).success).toBe(true);
    expect(AppliedMigration.safeParse({ id: '1-x', appliedAt: AT }).success).toBe(false);
    expect(AppliedMigration.safeParse({ id: '0001_X', appliedAt: AT }).success).toBe(false);
    // Same rule as file names: single hyphens between words, no leading/trailing hyphen.
    for (const id of ['0001--x', '0001-x-', '0001-', '0001-a--b']) {
      expect(AppliedMigration.safeParse({ id, appliedAt: AT }).success).toBe(false);
    }
  });
});
