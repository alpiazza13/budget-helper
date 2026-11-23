import type { DecodedMessage } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { shouldIngest, type IngestConfig } from './ingest.js';
import { unwrapForwarded } from './parsers/forwarded.js';

// Synthetic values only (CLAUDE.md rule 1).
const cfg: IngestConfig = {
  ingestSenders: ['alerts@notify.wellsfargo.com', 'Venmo@Venmo.com', 'TargetCard.Services@mycirclecard.target.com'],
  selfEmails: ['You@Example.com'],
  calcioSubject: /^\s*calcio update\s*$/gi,
};

const msg = (m: Partial<DecodedMessage> & Pick<DecodedMessage, 'from' | 'subject'>): DecodedMessage => ({
  id: 'm',
  internalDate: Date.UTC(2026, 10, 20, 15),
  ...m,
});
const ingest = (m: Parameters<typeof msg>[0]) => shouldIngest(unwrapForwarded(msg(m)), cfg);

const forwardOf = (from: string) =>
  ['---------- Forwarded message ---------', `From: ${from}`, 'Date: Nov 20, 2026', 'Subject: x', '', 'body'].join(
    '\n',
  );

describe('shouldIngest', () => {
  it('takes mail from an allowlisted sender, ignoring case', () => {
    expect(ingest({ from: 'Venmo <venmo@venmo.com>', subject: 'You paid Pal $8.00' })).toBe(true);
    expect(ingest({ from: 'ALERTS@notify.wellsfargo.com', subject: 'anything' })).toBe(true);
  });
  it('takes the owner’s forwards of an allowlisted sender (Target, Venmo)', () => {
    const text = forwardOf('TargetCard.Services@mycirclecard.target.com');
    expect(ingest({ from: 'First Last <you@example.com>', subject: 'Fwd: x', text })).toBe(true);
  });
  it('skips the owner’s forwards of anyone else', () => {
    const text = forwardOf('Newsletter <news@shop.example.com>');
    expect(ingest({ from: 'you@example.com', subject: 'Fwd: sale', text })).toBe(false);
  });
  it('takes the owner’s calcio logs, every time (the regex flags are not sticky)', () => {
    expect(ingest({ from: 'you@example.com', subject: ' Calcio update ', text: '45 minutes' })).toBe(true);
    expect(ingest({ from: 'you@example.com', subject: 'calcio update', text: '45 minutes' })).toBe(true);
  });
  it('skips the owner’s other mail and a calcio subject from anyone else', () => {
    expect(ingest({ from: 'you@example.com', subject: 'groceries list' })).toBe(false);
    expect(ingest({ from: 'friend@example.com', subject: 'calcio update' })).toBe(false);
  });
  it('skips a stranger forwarding an allowlisted sender', () => {
    const text = forwardOf('venmo@venmo.com');
    expect(ingest({ from: 'stranger@example.com', subject: 'Fwd: x', text })).toBe(false);
  });
});
