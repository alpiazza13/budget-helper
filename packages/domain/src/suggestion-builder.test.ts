import {
  DecodedMessage,
  type CalcioExtraction,
  type Envelope,
  type ParsedEvent,
  type VenmoPaymentEvent,
} from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { buildParserRegistry, parseMessage } from './parsers/registry.js';
import { UNKNOWN_VENUE } from './calcio.js';
import {
  VENMO_METHOD,
  buildDraft,
  enrichmentRequest,
  type BuildContext,
  type Enrichment,
} from './suggestion-builder.js';

// Synthetic config matching the scrubber's placeholders (scripts/lib/scrub.ts).
const ctx: BuildContext = {
  cardRoutes: {
    'wellsfargo:1111': { tab: 'spending', method: 'Autograph Card' },
    'wellsfargo:2222': { tab: 'spending', method: 'Bilt Card' },
    'bofa:*': { tab: 'partner_spending', method: 'Credit Card' },
    'target:*': { tab: 'spending', method: 'Target Card' },
  },
  identity: {
    selfEmails: ['you@example.com'],
    selfNames: ['First Last'],
    partnerNames: ['Partner Name'],
    venmoDirectOwner: 'partner',
  },
};

const enrichment: Enrichment = {
  kind: 'purchase',
  value: { description: 'Desc', category: 'Cat', confidence: 0.5 },
};
const calcio: CalcioExtraction = {
  date: '2026-11-08',
  durationMinutes: 45,
  teamOrEvent: 'elders',
  leadIn: '11/8, 45 minutes,',
  confidence: 0.4,
};

/** Build like the sync does: ask for what the event needs, then build with the answer. */
function draftOf(event: ParsedEvent) {
  const req = enrichmentRequest(event, ctx);
  const answer: Enrichment | undefined =
    req === undefined ? undefined : req.kind === 'calcio' ? { kind: 'calcio', value: calcio, read: 'ai' } : enrichment;
  return buildDraft(event, ctx, answer);
}

/** `type tab cents [method]` per operation: the deterministic facts a draft must get right. */
const summary = (event: ParsedEvent) =>
  draftOf(event).operations.map((op) =>
    op.type === 'adjust'
      ? `adjust ${op.tabKey} ${op.deltaCents}`
      : `append ${op.tabKey} ${op.row.priceCents} ${'method' in op.row ? op.row.method : 'location' in op.row ? op.row.location : op.row.whoPaid}`,
  );

// ---------- Every committed fixture, end to end (parse → draft) ----------

// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- typed by the annotation below
const files: Record<string, string> =
  // @ts-expect-error -- provided by Vite at test time only (see golden.test.ts)
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- see above
  import.meta.glob('../test/fixtures/*/*/*', { query: '?raw', import: 'default', eager: true });

function fixtureEvent(name: string): ParsedEvent {
  const read = (f: string) => files[`../test/fixtures/${name}/${f}`];
  const headers = JSON.parse(read('headers.json') ?? '{}') as Record<string, unknown>;
  const html = read('body.html');
  const text = read('body.txt');
  const msg = DecodedMessage.parse({ ...headers, ...(html ? { html } : {}), ...(text ? { text } : {}) });
  const registry = buildParserRegistry({ selfEmails: ['you@example.com'], calcioSubject: /^\s*calcio update\s*$/i });
  const result = parseMessage(msg, registry);
  if (result.kind !== 'events' || !result.events[0]) throw new Error(`${name} has no event`);
  return result.events[0];
}

describe('fixtures → drafts (tabs, methods, amounts)', () => {
  const expected: Record<string, string[]> = {
    'wellsfargo-card/card-1111': ['append spending 3321 Autograph Card'],
    'wellsfargo-card/city-location': ['append spending 3093 Autograph Card'],
    'wellsfargo-card/phone-location': ['append spending 2168 Bilt Card'],
    'bofa-card/plain-merchant': ['append partner_spending 740 Credit Card'],
    'target-card-forwarded/purchase-1': ['append spending 4089 Target Card'],
    // Direct copies are the partner's account (VENMO_DIRECT_OWNER).
    'venmo/direct-paid-friend': ['append partner_spending 1300 Venmo'],
    'venmo/direct-friend-paid-you': ['adjust partner_spending -1800'],
    'venmo/direct-friend-paid-to-account': ['adjust partner_spending -5000'],
    // Seen from the partner's side: the owner paid the partner back.
    'venmo/direct-self-paid-to-account': ['adjust partner_spending -626', 'append spending 626 Venmo'],
    'venmo/fwd-paid-friend': ['append spending 445000 Venmo'],
    'venmo/fwd-friend-paid-you': ['adjust spending -1500'],
    'venmo/fwd-paid-partner': ['adjust partner_spending -5200', 'append spending 5200 Venmo'],
    'venmo/fwd-partner-paid-you': ['adjust spending -30000', 'append partner_spending 30000 Venmo'],
    'venmo/fwd-partner-paid-to-account': ['adjust spending -3645', 'append partner_spending 3645 Venmo'],
    'calcio-update/log-1': [`append calcio 0 ${UNKNOWN_VENUE}`],
  };
  for (const [name, ops] of Object.entries(expected)) {
    it(name, () => {
      expect(summary(fixtureEvent(name))).toEqual(ops);
    });
  }

  it('dates come from the event, never the suggester', () => {
    const event = fixtureEvent('venmo/fwd-partner-paid-you');
    const append = draftOf(event).operations.find((op) => op.type === 'append');
    expect(append?.type === 'append' && append.row.date).toBe('2026-10-24');
  });
});

// ---------- Synthetic edge cases ----------

const venmo = (over: Partial<VenmoPaymentEvent> = {}): VenmoPaymentEvent => ({
  type: 'venmo_payment',
  direction: 'received',
  counterpartyName: 'Partner Name',
  amountCents: 2500,
  note: 'dinner',
  date: '2026-11-20',
  envelope: { kind: 'forwarded', by: 'you@example.com' },
  ...over,
});

describe('buildDraft', () => {
  it('a reimbursement: adjust without a picked row, then the payer’s provisional row', () => {
    const draft = draftOf(venmo());
    expect(draft.kind).toBe('reimbursement');
    expect(draft.dedupeKey).toBe('venmo:partner:self:2500:2026-11-20');
    expect(draft.operations[0]).toEqual({ type: 'adjust', tabKey: 'spending', deltaCents: -2500 });
    expect(draft.operations[1]).toEqual({
      type: 'append',
      tabKey: 'partner_spending',
      row: { date: '2026-11-20', description: 'Desc', category: 'Cat', method: VENMO_METHOD, priceCents: 2500 },
    });
  });

  it('a payment to a friend is a venmo_payment with no dedupe key', () => {
    const draft = draftOf(venmo({ direction: 'paid', counterpartyName: 'Pal Person' }));
    expect(draft.kind).toBe('venmo_payment');
    expect(draft.dedupeKey).toBeUndefined();
  });

  it('a direct (auto-forwarded) copy addressed to the owner is the owner’s account', () => {
    const envelope: Envelope = { kind: 'direct', to: ['you@example.com'] };
    expect(summary(venmo({ envelope, direction: 'paid', counterpartyName: 'Pal' }))).toEqual([
      'append spending 2500 Venmo',
    ]);
  });

  it('flags an unknown forwarder or a self-payment for review, with no operations', () => {
    for (const event of [
      venmo({ envelope: { kind: 'forwarded', by: 'stranger@example.com' } }),
      venmo({ counterpartyName: 'First Last' }),
    ]) {
      const draft = draftOf(event);
      expect(draft.operations).toEqual([]);
      expect(draft.warnings).toMatchObject([{ code: 'needs_review' }]);
      expect(enrichmentRequest(event, ctx)).toBeUndefined();
    }
  });

  it('an unknown card asks for nothing and names no digits', () => {
    const event: ParsedEvent = {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      last4: '9999',
      amountCents: 100,
      merchantRaw: 'SHOP',
      date: '2026-11-20',
    };
    expect(enrichmentRequest(event, ctx)).toBeUndefined();
    const draft = buildDraft(event, ctx);
    expect(draft.operations).toEqual([]);
    expect(draft.warnings[0]?.code).toBe('needs_review');
    expect(draft.warnings[0]?.message).not.toContain('9999');
  });

  it('never sends the counterparty’s name to the suggester', () => {
    const req = enrichmentRequest(venmo({ direction: 'paid', counterpartyName: 'Pal Person' }), ctx);
    expect(JSON.stringify(req)).not.toContain('Pal Person');
    expect(req).toMatchObject({ kind: 'purchase', request: { source: 'venmo', counterparty: 'friend' } });
  });

  describe('calcio', () => {
    const event: ParsedEvent = {
      type: 'calcio_log',
      text: '11/8, 45 minutes, elders match, we won 3-1, had some guest\nplayers',
      sentAt: '2026-11-09T00:14:25.000Z',
      sentDate: '2026-11-08',
    };
    const messages = (d: ReturnType<typeof buildDraft>) => d.warnings.map((w) => w.message);

    it('a venue from memory: no warning, the notes cut from the text, the team remembered', () => {
      const d = buildDraft(event, ctx, {
        kind: 'calcio',
        value: calcio,
        read: 'ai',
        venue: { location: 'Pier 40', date: '2026-11-01', source: 'memory' },
      });
      expect(d.operations[0]).toEqual({
        type: 'append',
        tabKey: 'calcio',
        row: {
          date: '2026-11-08',
          durationMinutes: 45,
          location: 'Pier 40',
          priceCents: 0,
          notes: 'elders match, we won 3-1, had some guest players',
        },
      });
      expect(d.warnings).toEqual([]);
      expect(d.calcioTeam).toBe('elders');
    });

    it('price 0, the venue flagged when unknown or guessed', () => {
      const unknown = buildDraft(event, ctx, { kind: 'calcio', value: calcio, read: 'ai' });
      expect(messages(unknown)).toEqual(['no venue known: fill in the location']);
      expect(unknown.operations[0]).toMatchObject({ row: { location: UNKNOWN_VENUE } });
      const guessed = buildDraft(event, ctx, { kind: 'calcio', value: { ...calcio, venueGuess: 'Park' }, read: 'ai' });
      expect(guessed.operations[0]).toMatchObject({ row: { location: 'Park', priceCents: 0, durationMinutes: 45 } });
      expect(messages(guessed)).toEqual(['the venue is a guess: check it']);
    });

    it('flags a lead-in that is not the start of the text, and keeps the whole text', () => {
      const d = buildDraft(event, ctx, { kind: 'calcio', value: { ...calcio, leadIn: '11/8, 45 min,' }, read: 'ai' });
      expect(d.operations[0]).toMatchObject({ row: { notes: event.text.replace(/\s+/g, ' ') } });
      expect(messages(d)).toContain("couldn't separate the date and duration from the notes: trim them from the notes");
    });

    it('checks the date and duration the AI read', () => {
      const d = buildDraft(event, ctx, {
        kind: 'calcio',
        value: { ...calcio, date: '2026-11-07', durationMinutes: 50 },
        read: 'ai',
      });
      expect(d.operations[0]).toMatchObject({ row: { date: '2026-11-08', durationMinutes: 50 } });
      expect(messages(d)).toEqual([
        'the AI read a different date than the one written: check the date',
        "the duration isn't written in the log: check it",
        'no venue known: fill in the location',
      ]);
    });

    it('a quote that is not in the text never supplies the written date', () => {
      const plain: ParsedEvent = { ...event, text: 'Yesterday, 45 minutes, elders match' };
      const d = buildDraft(plain, ctx, {
        kind: 'calcio',
        value: { ...calcio, date: '2026-11-07', leadIn: '11/1, 45 minutes,' },
        read: 'ai',
      });
      expect(d.operations[0]).toMatchObject({ row: { date: '2026-11-07' } });
      expect(messages(d)).not.toContain('the AI read a different date than the one written: check the date');
    });

    it('a period only from the AI', () => {
      const d = buildDraft(event, ctx, { kind: 'calcio', value: { ...calcio, period: 'Fall league' }, read: 'ai' });
      expect(d.operations[0]).toMatchObject({ row: { period: 'Fall league' } });
    });

    it('placeholders: send date, no duration, the whole text, no team; no date or duration checks', () => {
      const d = buildDraft(event, ctx, {
        kind: 'calcio',
        value: { date: '2026-11-08', durationMinutes: 0, teamOrEvent: '', leadIn: '', confidence: 0 },
        read: 'placeholder',
      });
      expect(d.operations[0]).toMatchObject({
        row: { date: '2026-11-08', durationMinutes: 0, notes: event.text.replace(/\s+/g, ' ') },
      });
      expect(messages(d)).toEqual(['no venue known: fill in the location']);
      expect(d.calcioTeam).toBeUndefined();
    });

    it('asks with the text redacted (names), never the original', () => {
      const named: ParsedEvent = { ...event, text: '11/8, 45 minutes, elders with Partner Name' };
      const req = enrichmentRequest(named, ctx);
      expect(req?.kind === 'calcio' && req.request.text).toBe('11/8, 45 minutes, elders with [partner]');
    });
  });

  it('throws if a requested enrichment is missing', () => {
    expect(() => buildDraft(venmo(), ctx)).toThrow(/missing/);
    expect(() =>
      buildDraft({ type: 'calcio_log', text: 'x', sentAt: '2026-11-09T00:14:25.000Z', sentDate: '2026-11-08' }, ctx),
    ).toThrow(/missing/);
  });
});
