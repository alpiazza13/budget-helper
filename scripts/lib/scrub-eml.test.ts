import { describe, expect, it } from 'vitest';
import { scrubConfigFromEnv } from './scrub.js';
import { scrubEml } from './scrub-eml.js';

const cfg = scrubConfigFromEnv({
  SELF_NAMES: 'Zebulon Quixley',
  SELF_EMAILS: 'zeb.q@sentinel-mail.test',
  PARTNER_NAMES: 'Ximena Válquez',
  GMAIL_ACCOUNT: 'budget.box@sentinel-mail.test',
  INGEST_SENDERS: 'venmo@venmo.com',
  CARD_ROUTES: '{}',
});

// The partner's name hides inside quoted-printable (soft line break + encoded á) and a base64 RFC 2047 subject.
const subject = `=?UTF-8?B?${Buffer.from('Ximena Válquez paid you $12.00').toString('base64')}?=`;
const eml = [
  'Received: from mx.sentinel-mail.test by sentinel; Tue, 10 Nov 2026 21:15:00 -0500',
  'DKIM-Signature: v=1; a=rsa-sha256; d=venmo.com; b=AAAA',
  'From: Venmo <venmo@venmo.com>',
  'To: Zebulon Quixley <zeb.q@sentinel-mail.test>, Contact Nickname <budget.box@sentinel-mail.test>, Pal <pal@elsewhere.test>',
  `Subject: ${subject}`,
  'Date: Tue, 10 Nov 2026 21:15:00 -0500',
  'Message-ID: <abc@sentinel-mail.test>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Xim=',
  'ena V=C3=A1lquez paid you $12.00. Note: dinner',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('<p>Ximena Válquez paid you <b>$12.00</b> <a href="https://venmo.com/x?id=1">view</a></p>').toString(
    'base64',
  ),
  '--b1--',
  '',
].join('\r\n');

describe('scrubEml', () => {
  it('decodes before scrubbing and keeps only From/To/Subject/Date', async () => {
    const r = await scrubEml(Buffer.from(eml), 'msg-1', 1_794_370_500_000, cfg);
    if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
    expect(r.headers).toEqual({
      id: 'msg-1',
      internalDate: 1_794_370_500_000,
      from: 'Venmo <venmo@venmo.com>',
      to: 'First Last <you@example.com>, Budget Inbox <budget-inbox@example.com>, Someone <someone@example.com>',
      subject: 'Partner Name paid you $12.00',
      date: 'Tue, 10 Nov 2026 21:15:00 -0500',
    });
    expect(r.text).toContain('Partner Name paid you $12.00. Note: dinner');
    expect(r.html).toBe('<p>Partner Name paid you <b>$12.00</b> <a href="https://scrubbed.example/">view</a></p>');
    expect(JSON.stringify(r)).not.toMatch(/Ximena|Válquez|Zebulon|sentinel-mail|Nickname|Pal|DKIM|Received/);
  });

  it('falls back to the Date header when there is no capture sidecar', async () => {
    const r = await scrubEml(Buffer.from(eml), 'msg-1', undefined, cfg);
    expect(r.ok && r.headers.internalDate).toBe(Date.parse('Tue, 10 Nov 2026 21:15:00 -0500'));
  });

  it('refuses output that still contains a private value', async () => {
    // An HTML entity hides the accented surname from the replacement regex; the survivor check decodes it.
    const html = Buffer.from('<p>Ximena V&aacute;lquez paid you</p>').toString('base64');
    const leaky = eml.replace(/^[A-Za-z0-9+/=]{40,}$/m, html);
    const r = await scrubEml(Buffer.from(leaky), 'm', 1, cfg);
    expect(r).toEqual({ ok: false, survivors: ['partner-name'] });
  });
});
