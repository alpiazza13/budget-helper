import { describe, expect, it } from 'vitest';
import { findForwardedBlock, unwrapForwarded } from './forwarded.js';

const base = { id: 'm1', internalDate: Date.UTC(2026, 10, 13, 15, 0) };

const gmailForward = [
  'FYI',
  '',
  '---------- Forwarded message ---------',
  'From: Venmo <venmo@venmo.com>',
  'Date: Mon, Nov 10, 2026 at 11:45 PM',
  'Subject: Partner Name paid you $25.00',
  'To: <you@example.com>',
  '',
  '',
  'Partner Name paid you $25.00',
  'Note: dinner',
].join('\n');

describe('unwrapForwarded', () => {
  it('extracts the original sender, subject, date and body from a Gmail forward', () => {
    const view = unwrapForwarded({
      ...base,
      from: 'First Last <You@Example.com>',
      subject: 'Fwd: Partner Name paid you $25.00',
      text: gmailForward,
    });
    expect(view).toEqual({
      ...base,
      envelopeFrom: 'you@example.com',
      envelopeTo: [],
      forwarded: true,
      from: 'venmo@venmo.com',
      fromName: 'Venmo',
      subject: 'Partner Name paid you $25.00',
      // The original date (late forward three days later), not the forward's.
      originalDate: '2026-11-10',
      text: 'Partner Name paid you $25.00\nNote: dinner',
    });
  });

  it('reads an Apple Mail forward from the HTML when there is no text part', () => {
    const html =
      '<div>Begin forwarded message:</div><br><div><b>From: </b>Venmo &lt;venmo@venmo.com&gt;</div>' +
      '<div><b>Subject: </b>You paid Pal $8.00</div><div><b>Date: </b>November 9, 2026 at 8:00:00 PM EST</div>' +
      '<div><b>To: </b>you@example.com</div><br><div>You paid Pal $8.00</div>';
    const view = unwrapForwarded({ ...base, from: 'you@example.com', subject: 'Fwd: You paid Pal $8.00', html });
    expect(view).toMatchObject({
      forwarded: true,
      envelopeFrom: 'you@example.com',
      from: 'venmo@venmo.com',
      subject: 'You paid Pal $8.00',
      originalDate: '2026-11-09',
      text: 'You paid Pal $8.00',
      html,
    });
  });

  it('leaves a direct message as is', () => {
    const view = unwrapForwarded({
      ...base,
      from: 'Venmo <venmo@venmo.com>',
      to: 'Someone <Someone@Example.com>',
      subject: ' You paid Pal $8.00 ',
      text: 'body',
    });
    expect(view).toEqual({
      ...base,
      envelopeFrom: 'venmo@venmo.com',
      envelopeTo: ['someone@example.com'],
      forwarded: false,
      from: 'venmo@venmo.com',
      fromName: 'Venmo',
      subject: 'You paid Pal $8.00',
      text: 'body',
    });
  });

  it('joins header values wrapped onto the next line', () => {
    const text = [
      '---------- Forwarded message ---------',
      'From: Venmo <venmo@venmo.com>',
      'Date: Mon, Nov 2, 2026 at 9:45 PM',
      'Subject: Partner Name paid $36.45 to your Venmo account. Leave it in Venmo or',
      'transfer it to your bank account.',
      'To: <you@example.com>',
      '',
      'Partner Name paid you $36.45',
    ].join('\n');
    const view = unwrapForwarded({ ...base, from: 'you@example.com', subject: 'Fwd: x', text });
    expect(view.subject).toBe(
      'Partner Name paid $36.45 to your Venmo account. Leave it in Venmo or transfer it to your bank account.',
    );
    expect(view.text).toBe('Partner Name paid you $36.45');
  });

  it('treats a marker without a readable From line as not forwarded', () => {
    const text = '---------- Forwarded message ---------\nhello there';
    expect(unwrapForwarded({ ...base, from: 'you@example.com', subject: 'Fwd: x', text }).forwarded).toBe(false);
  });

  it('omits originalDate when the forwarded date is unreadable or invalid', () => {
    const text = gmailForward.replace('Mon, Nov 10, 2026 at 11:45 PM', 'Feb 30, 2026');
    const view = unwrapForwarded({ ...base, from: 'you@example.com', subject: 'Fwd: x', text });
    expect(view.forwarded).toBe(true);
    expect(view.originalDate).toBeUndefined();
  });
});

describe('findForwardedBlock', () => {
  it('returns undefined without a marker', () => {
    expect(findForwardedBlock('From: someone@example.com\nhello')).toBeUndefined();
  });
});
