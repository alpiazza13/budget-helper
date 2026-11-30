import { describe, expect, it } from 'vitest';
import { manualDraft, singleMoneyAmount } from './manual.js';

describe('singleMoneyAmount', () => {
  it.each([
    ['You received $45.00 from Pal Person', 4500],
    ['You received $45 from Pal Person', 4500],
    ['Total: $ 12.50', 1250],
    ['Amount 45.00 USD', 4500],
    ['Paid $1,234.56 today.', 123456],
    ['(Pal Person requests $20.00)', 2000],
  ])('finds the one amount in %j', (text, cents) => {
    expect(singleMoneyAmount(text)).toBe(cents);
  });

  it('counts the same amount in the subject and the body once', () => {
    expect(singleMoneyAmount('You received $45.00', 'Pal Person sent you $45.00 on 11/28/2026.')).toBe(4500);
    expect(singleMoneyAmount('$45', 'that is 45.00 dollars')).toBe(4500);
  });

  it('gives nothing for two different amounts', () => {
    expect(singleMoneyAmount('You received $45.00', 'Your balance is $120.00')).toBeUndefined();
  });

  it.each([
    ['no amount at all'],
    ['Order 45 shipped'],
    ['Sent on 11/28/2026 at 1:15 PM'],
    ['Code 123456, year 2026'],
    ['Order #45.00'],
    ['Refund of -$45.00'],
    ['US$45.00'],
    ['$4.5'],
    ['4.5'],
    ['$45.000'],
    ['version 1.2.30'],
    ['$0.00'],
  ])('gives nothing for %j', (text) => {
    expect(singleMoneyAmount(text)).toBeUndefined();
  });

  it('ignores a plain number next to a money amount', () => {
    expect(singleMoneyAmount('Order 1234: $9.99 for 2 items')).toBe(999);
  });
});

describe('manualDraft', () => {
  // 2026-11-29T02:30Z is still Nov 28 in New York.
  const internalDate = Date.parse('2026-11-29T02:30:00Z');

  it('prefills the New York send date and the one amount', () => {
    expect(manualDraft({ internalDate, subject: 'You received $45.00', text: 'From Pal Person.' })).toEqual({
      date: '2026-11-28',
      priceCents: 4500,
    });
  });

  it('leaves the price out when it is not certain', () => {
    expect(manualDraft({ internalDate, subject: '$1.00 or $2.00', text: '' })).toEqual({ date: '2026-11-28' });
  });
});
