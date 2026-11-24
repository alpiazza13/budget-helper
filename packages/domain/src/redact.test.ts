import { describe, expect, it } from 'vitest';
import { redactForAi } from './redact.js';

const names = { selfNames: ['First Last'], partnerNames: ['Jane Doe', 'Janie Doe'] };
const r = (text: string) => redactForAi(text, names);

describe('redactForAi', () => {
  it('masks links and email addresses', () => {
    expect(r('See https://example.com/a?b=1 or www.example.org.')).toBe('See [link] or [link]');
    expect(r('Reply to you@example.com today')).toBe('Reply to [email] today');
  });

  it('masks card numbers, last-4 digits and phone numbers', () => {
    expect(r('Card 4111 1111 1111 1111 was used')).toBe('Card [card number] was used');
    expect(r('your card ending in 1111')).toBe('your card ending in [last4]');
    expect(r('Account # 2222 debited')).toBe('Account # [last4] debited');
    expect(r('paid with ****3333 and x4444')).toBe('paid with [last4] and [last4]');
    expect(r('Call (212) 555-0100 or 212.555.0199')).toBe('Call [phone] or [phone]');
  });

  it('masks codes and long numbers, but keeps amounts, dates and years', () => {
    expect(r('Your code is 482913')).toBe('Your code is [number]');
    expect(r('Reference 12345678901')).toBe('Reference [number]');
    const kept = 'Paid $1,234.56 and 15 dollars and 1234567.89 on 11/20/2026, November 20, 2026 (zip 10001)';
    expect(r(kept)).toBe(kept);
    expect(r('total $123456 today')).toBe('total $123456 today');
  });

  it('replaces configured names with roles, ignoring case, accents and spacing (A1)', () => {
    expect(r('Jane Doe sent you $40.00')).toBe('[partner] sent you $40.00');
    expect(r('Hi First, JANE paid')).toBe('Hi [owner], [partner] paid');
    expect(r('Jáne   Doe and janie')).toBe('[partner] and [partner]');
  });

  it('matches whole words only, and masks a shared part without saying whose', () => {
    expect(r('Janet and Firstly came')).toBe('Janet and Firstly came');
    const shared = redactForAi('Doe household', { selfNames: ['Sam Doe'], partnerNames: ['Jane Doe'] });
    expect(shared).toBe('[name] household');
  });

  it('never re-masks an inserted mask, even when a name part is a mask word', () => {
    const odd = { selfNames: ['Card Number'], partnerNames: ['Partner Name'] };
    expect(redactForAi('Partner Name came; card 4111 1111 1111 1111', odd)).toBe(
      '[partner] came; [owner] [card number]',
    );
    expect(redactForAi('call 212-555-0100, Name', odd)).toBe('call [phone], [partner]');
  });

  it('removes accents from the rest of the text too', () => {
    expect(r('Café crème')).toBe('Cafe creme');
  });
});
