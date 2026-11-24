import { describe, expect, it } from 'vitest';
import { isAccountSecurityMail } from './account-security.js';

const view = (from: string, subject: string, envelopeFrom = from) => ({ from, envelopeFrom, subject });

describe('isAccountSecurityMail', () => {
  it('matches known account senders, directly or forwarded', () => {
    expect(isAccountSecurityMail(view('no-reply@accounts.google.com', 'Hello'))).toBe(true);
    expect(isAccountSecurityMail(view('you@example.com', 'Fwd: hi', 'no-reply@accounts.google.com'))).toBe(true);
  });

  it('matches security subjects from any sender', () => {
    for (const subject of [
      'Security alert',
      'Your verification code is ready',
      'New sign-in to your account',
      'Reset your password',
      'Budget Helper was granted access to your Google Account',
      'Your one-time passcode',
    ]) {
      expect(isAccountSecurityMail(view('noreply@example.com', subject)), subject).toBe(true);
    }
  });

  it('lets budget mail through', () => {
    expect(isAccountSecurityMail(view('you@example.com', 'Whole Foods $15'))).toBe(false);
    expect(isAccountSecurityMail(view('alerts@zelle.example', 'You received money with Zelle'))).toBe(false);
  });
});
