import { describe, expect, it } from 'vitest';
import { TABLE_KEYS, TABLES, tableNames, toCreateTableInput } from './tables.js';

describe('table definitions', () => {
  it('prefixes every table name', () => {
    expect(tableNames('bh-dev-')).toEqual({
      users: 'bh-dev-Users',
      emails: 'bh-dev-SourceEmails',
      suggestions: 'bh-dev-Suggestions',
      interactions: 'bh-dev-Interactions',
      memory: 'bh-dev-Memory',
      rules: 'bh-dev-ParsingRules',
      meta: 'bh-dev-Meta',
    });
  });

  it('builds on-demand CreateTable inputs with each key attribute defined once', () => {
    for (const key of TABLE_KEYS) {
      const input = toCreateTableInput(TABLES[key], 'p-');
      expect(input.BillingMode).toBe('PAY_PER_REQUEST');
      const names = input.AttributeDefinitions?.map((a) => a.AttributeName) ?? [];
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('declares the GSIs from ARCHITECTURE §4', () => {
    const s = toCreateTableInput(TABLES.suggestions, '');
    expect(s.GlobalSecondaryIndexes?.map((i) => i.IndexName)).toEqual(['byStatus', 'byDedupeKey']);
    expect(s.AttributeDefinitions).toContainEqual({ AttributeName: 'createdAt', AttributeType: 'S' });
    const e = toCreateTableInput(TABLES.emails, '');
    expect(e.GlobalSecondaryIndexes?.[0]?.KeySchema).toEqual([
      { AttributeName: 'disposition', KeyType: 'HASH' },
      { AttributeName: 'internalDate', KeyType: 'RANGE' },
    ]);
    // Sparse: only emails still waiting carry `waiting` (item 3 before Stage 8, ADR-0024).
    expect(e.GlobalSecondaryIndexes?.[1]).toEqual({
      IndexName: 'byWaiting',
      KeySchema: [
        { AttributeName: 'waiting', KeyType: 'HASH' },
        { AttributeName: 'internalDate', KeyType: 'RANGE' },
      ],
      Projection: { ProjectionType: 'ALL' },
    });
    expect(e.AttributeDefinitions).toContainEqual({ AttributeName: 'waiting', AttributeType: 'S' });
    expect(toCreateTableInput(TABLES.users, '').GlobalSecondaryIndexes).toBeUndefined();
  });

  it('rejects an attribute declared with two types', () => {
    expect(() =>
      toCreateTableInput(
        {
          name: 'X',
          partitionKey: { name: 'a', type: 'S' },
          indexes: [{ name: 'i', partitionKey: { name: 'a', type: 'N' } }],
        },
        '',
      ),
    ).toThrow(/two types/);
  });
});
