import { describe, expect, it } from 'vitest';
import { centsToSheetNumber, formatCents, parseMoneyToCents, sheetNumberToCents } from './money.js';

describe('parseMoneyToCents', () => {
  it.each([
    ['$12.34', 1234],
    ['12.34', 1234],
    ['$0.99', 99],
    ['$5', 500],
    ['$5.5', 550],
    ['$1,234.56', 123456],
    ['$1,234,567.89', 123456789],
    ['1234.56', 123456],
    ['-$5.00', -500],
    ['$-5.00', -500],
    ['-12.34', -1234],
    ['-$0.00', 0],
    [' $7.10 ', 710],
    ['$0.10', 10],
    ['$0.07', 7],
    ['$19.99', 1999], // a float multiply would give 1998.9999999999998
    ['$4.35', 435], // 4.35 * 100 = 434.99999999999994
  ])('%j → %d', (text, cents) => {
    expect(parseMoneyToCents(text)).toBe(cents);
  });

  it('never returns -0', () => {
    expect(Object.is(parseMoneyToCents('-0.00'), 0)).toBe(true);
  });

  it.each([
    '',
    '$',
    '12.345', // 3 decimals: refuse rather than round
    '12.',
    '.50',
    '1,23.45', // bad grouping
    '1,2345',
    ',123',
    '$$5',
    '--5',
    '-$-5',
    '5$',
    '12.34 USD',
    'USD 12.34',
    '1 234.56',
    '1e3',
    '0x10',
    'Infinity',
    '12,34',
    '$99999999999999.00', // 14 dollar digits: cents would not be a safe integer
  ])('rejects %j', (text) => {
    expect(parseMoneyToCents(text)).toBeUndefined();
  });

  it('accepts the largest supported amount exactly', () => {
    expect(parseMoneyToCents('$9,999,999,999,999.99')).toBe(999_999_999_999_999);
  });
});

describe('formatCents', () => {
  it.each([
    [0, '$0.00'],
    [7, '$0.07'],
    [99, '$0.99'],
    [1234, '$12.34'],
    [100000, '$1,000.00'],
    [123456789, '$1,234,567.89'],
    [-500, '-$5.00'],
    [-123456, '-$1,234.56'],
  ])('%d → %s', (cents, text) => {
    expect(formatCents(cents)).toBe(text);
  });

  it('round-trips through parseMoneyToCents', () => {
    for (const cents of [0, 1, 99, 100, 1999, 435, 123456789, -42]) {
      expect(parseMoneyToCents(formatCents(cents))).toBe(cents);
    }
  });

  it('rejects non-integers', () => {
    expect(() => formatCents(12.5)).toThrow(RangeError);
  });
});

describe('sheet numbers', () => {
  it('converts cents to the number written to a cell', () => {
    expect(centsToSheetNumber(1234)).toBe(12.34);
    expect(centsToSheetNumber(435)).toBe(4.35);
    expect(centsToSheetNumber(-500)).toBe(-5);
    expect(centsToSheetNumber(0)).toBe(0);
    expect(() => centsToSheetNumber(1.5)).toThrow(RangeError);
  });

  it('converts a cell number back to cents, rounding to the nearest cent', () => {
    expect(sheetNumberToCents(12.34)).toBe(1234);
    expect(sheetNumberToCents(4.35)).toBe(435);
    expect(sheetNumberToCents(19.99)).toBe(1999);
    expect(sheetNumberToCents(80 / 3)).toBe(2667);
    expect(sheetNumberToCents(-5)).toBe(-500);
    expect(Object.is(sheetNumberToCents(-0.001), 0)).toBe(true);
  });

  it('round-trips every cent value from 0 to $100', () => {
    for (let cents = 0; cents <= 10_000; cents++) {
      expect(sheetNumberToCents(centsToSheetNumber(cents))).toBe(cents);
    }
  });

  it('rejects non-finite and huge values', () => {
    expect(sheetNumberToCents(Number.NaN)).toBeUndefined();
    expect(sheetNumberToCents(Infinity)).toBeUndefined();
    expect(sheetNumberToCents(1e300)).toBeUndefined();
  });
});
