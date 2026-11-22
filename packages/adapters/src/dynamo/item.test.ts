import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  InvalidCursorError,
  ItemValidationError,
  SchemaVersionError,
  decodeCursor,
  encodeCursor,
  fromItem,
  isConditionFailure,
  pageSize,
  toItem,
} from './item.js';

const Thing = z.strictObject({ name: z.string(), cents: z.number().int() });

describe('toItem / fromItem', () => {
  it('stamps schemaVersion and keys, and strips them on read', () => {
    const item = toItem('T', Thing, 3, { name: 'a', cents: 1 }, { sk: 'x' });
    expect(item).toEqual({ name: 'a', cents: 1, sk: 'x', schemaVersion: 3 });
    expect(fromItem('T', Thing, 3, item, ['sk'])).toEqual({ name: 'a', cents: 1 });
  });

  it('refuses an item with another or a missing schemaVersion', () => {
    expect(() => fromItem('T', Thing, 2, { name: 'a', cents: 1, schemaVersion: 1 })).toThrow(SchemaVersionError);
    expect(() => fromItem('T', Thing, 2, { name: 'a', cents: 1 })).toThrow(/schemaVersion missing, expected 2/);
  });

  it('reports invalid items by path and code only, never by value', () => {
    let err: unknown;
    try {
      toItem('T', Thing, 1, { name: 'secret-sentinel', cents: 1.5 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ItemValidationError);
    expect((err as Error).message).toContain('cents');
    expect((err as Error).message).not.toContain('sentinel');
    expect(() => fromItem('T', Thing, 1, { name: 'a', cents: 1, extra: 'secret-sentinel', schemaVersion: 1 })).toThrow(
      ItemValidationError,
    );
  });
});

describe('cursors and paging', () => {
  it('round-trips a cursor and rejects garbage or the wrong key shape', () => {
    const Shape = z.strictObject({ id: z.string(), status: z.string(), createdAt: z.string() });
    const key = { id: 'x', status: 'pending', createdAt: '2026-01-01T00:00:00.000Z' };
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    expect(decodeCursor(encodeCursor(key), Shape)).toEqual(key);
    expect(decodeCursor(undefined, Shape)).toBeUndefined();
    expect(encodeCursor(undefined)).toBeUndefined();
    expect(() => decodeCursor('not json', Shape)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encode([1]), Shape)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encode({ id: 'x' }), Shape)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encode({ ...key, extra: { S: 'x' } }), Shape)).toThrow(InvalidCursorError);
  });

  it('clamps page sizes', () => {
    expect(pageSize(undefined)).toBe(50);
    expect(pageSize(0)).toBe(1);
    expect(pageSize(1000)).toBe(100);
  });

  it('recognizes condition failures, including inside transactions', () => {
    const plain = Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
    const tx = Object.assign(new Error('x'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    });
    const otherTx = Object.assign(new Error('x'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ThrottlingError' }],
    });
    expect(isConditionFailure(plain)).toBe(true);
    expect(isConditionFailure(tx)).toBe(true);
    expect(isConditionFailure(otherTx)).toBe(false);
    expect(isConditionFailure(new Error('x'))).toBe(false);
  });
});
