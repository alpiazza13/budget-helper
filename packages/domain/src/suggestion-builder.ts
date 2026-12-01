/**
 * Suggestion builder (DESIGN §6–9): a parsed event + routing → draft operations, warnings, kind and dedupe key.
 * Pure. The judgment fields (description, category, period; calcio fields) come from the suggester, which the
 * service calls in between: `enrichmentRequest` says what to ask, `buildDraft` uses the answer. Amounts, dates,
 * tabs, methods and accounts never come from the suggester (CLAUDE.md rule 4).
 */
import type {
  CalcioExtraction,
  CalcioLogEvent,
  CardIssuer,
  CardPurchaseEvent,
  DraftRow,
  LocalDate,
  Operation,
  ParsedEvent,
  PurchaseEnrichment,
  SpendingTabKey,
  SuggestionKind,
  VenmoPaymentEvent,
  Warning,
} from '@budget-helper/contracts';
import {
  UNKNOWN_VENUE,
  calcioNotes,
  capNotes,
  checkCalcioDate,
  durationInText,
  normalizeTeam,
  type CalcioExtractionRequest,
  type VenueHit,
} from './calcio.js';
import { venmoDedupeKey } from './dedupe.js';
import { redactForAi } from './redact.js';
import {
  classifyCounterparty,
  routeCard,
  venmoOwner,
  type CardRoutes,
  type CounterpartyClass,
  type IdentityConfig,
  type Party,
} from './routing.js';

export interface BuildContext {
  /** CARD_ROUTES */
  cardRoutes: CardRoutes;
  identity: IdentityConfig;
}

/** Method label of every Venmo row (DESIGN §8). */
export const VENMO_METHOD = 'Venmo';

/** The tab each person's spending goes to. */
export const TAB_OF: Readonly<Record<Party, SpendingTabKey>> = { self: 'spending', partner: 'partner_spending' };

/** What the suggester is asked for a row on a spending tab. Never includes the counterparty's name. */
export type PurchaseEnrichmentRequest =
  | {
      source: 'card';
      tabKey: SpendingTabKey;
      issuer: CardIssuer;
      merchantRaw: string;
      amountCents: number;
      date: LocalDate;
    }
  | {
      source: 'venmo';
      tabKey: SpendingTabKey;
      /** From the account owner's point of view. */
      direction: VenmoPaymentEvent['direction'];
      counterparty: CounterpartyClass;
      note: string;
      amountCents: number;
      date: LocalDate;
    };

export type EnrichmentRequest =
  { kind: 'purchase'; request: PurchaseEnrichmentRequest } | { kind: 'calcio'; request: CalcioExtractionRequest };

/**
 * A calcio log's answer. `read`: `ai` when the AI read the log (its date, duration and lead-in are checked), or
 * `placeholder` when it wasn't asked or failed (the send date, no duration, the whole text as notes; the service adds
 * the reason). `venue`: the team's venue from memory or the tab (`calcioVenue`), looked up after the AI named the team.
 */
export interface CalcioEnrichment {
  kind: 'calcio';
  value: CalcioExtraction;
  read: 'ai' | 'placeholder';
  venue?: VenueHit;
}

export type Enrichment = { kind: 'purchase'; value: PurchaseEnrichment } | CalcioEnrichment;

export interface Draft {
  kind: SuggestionKind;
  /** May be empty: nothing can be proposed without review (unknown card, unknown Venmo account). */
  operations: Operation[];
  /** AI fallback only: a partial row when a complete one can't be proposed (`fallbackDraft`). */
  draftRow?: DraftRow;
  warnings: Warning[];
  confidence: number;
  dedupeKey?: string;
  /** Calcio only: the normalized team the AI read (`normalizeTeam`), remembered with the approved row. */
  calcioTeam?: string;
}

// ---------- Venmo ----------

export type VenmoPlan =
  | { ok: false; warning: Warning }
  | {
      ok: true;
      owner: Party;
      counterparty: CounterpartyClass;
      /** The payee's original row is reduced: a reimbursement (DESIGN §8). */
      adjustTab?: SpendingTabKey;
      /** The payer gets a row for what they paid. */
      appendTab?: SpendingTabKey;
      dedupeKey?: string;
    };

/**
 * One rule covers the DESIGN §8 table: if the payee is the owner or partner, their original row is adjusted by −N;
 * if the payer is the owner or partner, they get a new row of N (Method `Venmo`). E.g. a friend pays the owner →
 * adjust only; the owner pays a friend → append only; the partner pays the owner → both.
 */
export function planVenmo(event: VenmoPaymentEvent, identity: IdentityConfig): VenmoPlan {
  const owner = venmoOwner(event.envelope, identity);
  if (owner === 'unknown') {
    return {
      ok: false,
      warning: { code: 'needs_review', message: 'forwarded by an unknown address: whose Venmo account is unclear' },
    };
  }
  const counterparty = classifyCounterparty(event.counterpartyName, identity);
  if (counterparty === owner) {
    return {
      ok: false,
      warning: { code: 'needs_review', message: 'the counterparty is the account owner: payer and payee are unclear' },
    };
  }
  const [payer, payee] = event.direction === 'paid' ? [owner, counterparty] : [counterparty, owner];
  const dedupeKey = venmoDedupeKey(event, owner, counterparty);
  return {
    ok: true,
    owner,
    counterparty,
    ...(payee === 'friend' ? {} : { adjustTab: TAB_OF[payee] }),
    ...(payer === 'friend' ? {} : { appendTab: TAB_OF[payer] }),
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
  };
}

function venmoDraft(event: VenmoPaymentEvent, ctx: BuildContext, enrichment: PurchaseEnrichment | undefined): Draft {
  const plan = planVenmo(event, ctx.identity);
  if (!plan.ok) return { kind: 'venmo_payment', operations: [], warnings: [plan.warning], confidence: 0 };
  const operations: Operation[] = [];
  if (plan.adjustTab) operations.push({ type: 'adjust', tabKey: plan.adjustTab, deltaCents: -event.amountCents });
  if (plan.appendTab) {
    const e = required(enrichment);
    operations.push({
      type: 'append',
      tabKey: plan.appendTab,
      row: {
        date: event.date,
        description: e.description,
        category: e.category,
        method: VENMO_METHOD,
        priceCents: event.amountCents,
        ...(e.period === undefined ? {} : { period: e.period }),
      },
    });
  }
  return {
    kind: plan.adjustTab ? 'reimbursement' : 'venmo_payment',
    operations,
    warnings: [],
    confidence: enrichment?.confidence ?? 1,
    ...(plan.dedupeKey === undefined ? {} : { dedupeKey: plan.dedupeKey }),
  };
}

// ---------- Cards and calcio ----------

function cardDraft(event: CardPurchaseEvent, ctx: BuildContext, enrichment: PurchaseEnrichment | undefined): Draft {
  const route = routeCard(event.issuer, event.last4, ctx.cardRoutes);
  if (route.kind === 'unknown') {
    return {
      kind: 'purchase',
      operations: [],
      // Never name the card digits: warnings are shown and may be logged.
      warnings: [{ code: 'needs_review', message: `no CARD_ROUTES entry for this ${event.issuer} card` }],
      confidence: 0,
    };
  }
  const e = required(enrichment);
  return {
    kind: 'purchase',
    operations: [
      {
        type: 'append',
        tabKey: route.tab,
        row: {
          date: event.date,
          description: e.description,
          category: e.category,
          method: route.method,
          priceCents: event.amountCents,
          ...(e.period === undefined ? {} : { period: e.period }),
        },
      },
    ],
    warnings: [],
    confidence: e.confidence,
  };
}

/**
 * A calcio row (DESIGN §9): price 0; notes are the owner's text minus the quoted lead-in; the date and duration are
 * checked against the text when the AI read the log; the venue comes from `enrichment.venue` (memory or the tab), else
 * the AI's guess or `unknown`, both flagged.
 */
function calcioDraft(event: CalcioLogEvent, enrichment: CalcioEnrichment): Draft {
  const e = enrichment.value;
  const warnings: Warning[] = [];
  const ai = enrichment.read === 'ai';
  const cut = calcioNotes(event.text, ai ? e.leadIn : '');
  if (cut.cut === 'failed') {
    warnings.push({
      code: 'needs_review',
      message: "couldn't separate the date and duration from the notes: trim them from the notes",
    });
  }
  const capped = capNotes(cut.notes);
  if (capped.cut)
    warnings.push({ code: 'needs_review', message: 'the notes were too long and were cut: check the end' });
  let date = event.sentDate;
  if (ai) {
    // Only a quote that really is the start of the text may supply a written M/D (else the first 30 characters).
    const leadIn = cut.cut === 'lead_in' ? e.leadIn : '';
    const checked = checkCalcioDate(e.date, { text: event.text, leadIn, sentDate: event.sentDate });
    date = checked.date;
    if (checked.warning) warnings.push(checked.warning);
    if (e.durationMinutes === 0) {
      warnings.push({ code: 'needs_review', message: 'no duration found: fill it in' });
    } else if (!durationInText(event.text, e.durationMinutes)) {
      warnings.push({ code: 'needs_review', message: "the duration isn't written in the log: check it" });
    }
  }
  const venue = enrichment.venue?.location;
  if (venue === undefined) {
    warnings.push({
      code: 'needs_review',
      message: e.venueGuess === undefined ? 'no venue known: fill in the location' : 'the venue is a guess: check it',
    });
  }
  const team = ai ? normalizeTeam(e.teamOrEvent) : undefined;
  return {
    kind: 'calcio',
    operations: [
      {
        type: 'append',
        tabKey: 'calcio',
        row: {
          date,
          durationMinutes: ai ? e.durationMinutes : 0,
          location: venue ?? e.venueGuess ?? UNKNOWN_VENUE,
          priceCents: 0,
          notes: capped.notes,
          ...(ai && e.period !== undefined && e.period !== '' ? { period: e.period } : {}),
        },
      },
    ],
    warnings,
    confidence: e.confidence,
    ...(team === undefined ? {} : { calcioTeam: team }),
  };
}

/** Category used when no judgment is available (the fake suggester, or the AI failed). */
export const PLACEHOLDER_CATEGORY = 'Uncategorized';

/**
 * Deterministic judgment fields for a request: the merchant text or Venmo note as the description (`Venmo` for an
 * empty note), category `Uncategorized`, no period, confidence 0. Used by the fake suggester and, flagged
 * `needs_review`, when the AI can't answer, so an AI outage never loses a known-sender email (DESIGN §12).
 */
export function placeholderEnrichment(request: PurchaseEnrichmentRequest): PurchaseEnrichment {
  const raw = request.source === 'card' ? request.merchantRaw : request.note;
  const description = raw.replace(/\s+/g, ' ').trim().slice(0, 500).trim() || 'Venmo';
  return { description, category: PLACEHOLDER_CATEGORY, confidence: 0 };
}

function required(enrichment: PurchaseEnrichment | undefined): PurchaseEnrichment {
  if (!enrichment) throw new Error('buildDraft: the purchase enrichment requested for this event is missing');
  return enrichment;
}

/**
 * A card alert can only be trusted as a fact source when it came straight from the bank or was forwarded by the
 * owner. Parsers recognize a forward by its inner `From:` line, which is body text anyone can type, so a card event
 * in a forward from any other address gets `needs_review` (Venmo gets the same through `venmoOwner`). Every email is
 * stored (ADR-0018), so such forwards now reach the parsers.
 */
export function untrustedForwardWarning(
  event: ParsedEvent,
  view: { forwarded: boolean; envelopeFrom: string },
  selfEmails: readonly string[],
): Warning | undefined {
  if (event.type !== 'card_purchase' || !view.forwarded) return undefined;
  const by = view.envelopeFrom.trim().toLowerCase();
  if (selfEmails.some((e) => e.trim().toLowerCase() === by)) return undefined;
  return { code: 'needs_review', message: 'card alert forwarded by an unknown address: check it is genuine' };
}

// ---------- Entry points ----------

/** What to ask the suggester for `event`, or `undefined` if nothing (e.g. an unknown card, a pure reimbursement). */
export function enrichmentRequest(event: ParsedEvent, ctx: BuildContext): EnrichmentRequest | undefined {
  switch (event.type) {
    case 'card_purchase': {
      const route = routeCard(event.issuer, event.last4, ctx.cardRoutes);
      if (route.kind === 'unknown') return undefined;
      const { issuer, merchantRaw, amountCents, date } = event;
      return {
        kind: 'purchase',
        request: { source: 'card', tabKey: route.tab, issuer, merchantRaw, amountCents, date },
      };
    }
    case 'venmo_payment': {
      const plan = planVenmo(event, ctx.identity);
      if (!plan.ok || !plan.appendTab) return undefined;
      const { direction, note, amountCents, date } = event;
      return {
        kind: 'purchase',
        request: {
          source: 'venmo',
          tabKey: plan.appendTab,
          direction,
          counterparty: plan.counterparty,
          note,
          amountCents,
          date,
        },
      };
    }
    case 'calcio_log':
      return {
        kind: 'calcio',
        request: {
          // Redacted like the fallback's text (owner decision D1): the notes are cut from the original by code.
          text: redactForAi(event.text, { selfNames: ctx.identity.selfNames, partnerNames: ctx.identity.partnerNames }),
          sentAt: event.sentAt,
          sentDate: event.sentDate,
        },
      };
  }
}

/**
 * The draft for `event`, given the suggester's answer to `enrichmentRequest(event, ctx)` (`undefined` when nothing
 * was requested). Throws if a requested enrichment is missing or of the wrong kind.
 */
export function buildDraft(event: ParsedEvent, ctx: BuildContext, enrichment?: Enrichment): Draft {
  const purchase = enrichment?.kind === 'purchase' ? enrichment.value : undefined;
  switch (event.type) {
    case 'card_purchase':
      return cardDraft(event, ctx, purchase);
    case 'venmo_payment':
      return venmoDraft(event, ctx, purchase);
    case 'calcio_log':
      if (enrichment?.kind !== 'calcio') throw new Error('buildDraft: the calcio extraction is missing');
      return calcioDraft(event, enrichment);
  }
}
