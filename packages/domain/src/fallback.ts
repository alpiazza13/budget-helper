/**
 * The AI fallback for `unparsed` emails (DESIGN §12, ADR-0018). Pure: what to ask (`fallbackRequest`), and turning
 * the answer into a draft (`fallbackDraft`), with the checks that keep the AI from deciding facts:
 * - a known sender (the email has a `parserId`: format drift) gets description, category and period only, with
 *   `needs_review` (CLAUDE.md rule 4);
 * - otherwise the amount must be **quoted** from the email text the AI saw and is parsed by code
 *   (`amountFromQuote`), and the date must fall near the send date;
 * - anything missing or failing a check leaves a partial `draftRow` and no operations (decision D2).
 * Every fallback suggestion is flagged `needs_review`.
 */
import type { DraftRow, FallbackExtraction, LocalDate, Operation, Warning } from '@budget-helper/contracts';
import { addDays, compareLocalDates, localDateOf } from './dates.js';
import { parseMoneyToCents } from './money.js';
import type { MessageView } from './parsers/types.js';
import { redactDomain, redactForAi, type RedactionNames } from './redact.js';
import type { Draft } from './suggestion-builder.js';

/** Longest email text sent to the AI (characters). Longer text is cut, and the request says so. */
export const MAX_FALLBACK_TEXT = 12_000;
/** The fallback's date must lie in [send date − this, send date + 1]. */
export const FALLBACK_DATE_LOOKBACK_DAYS = 60;
/** Fallback suggestions never claim more confidence than this. */
export const FALLBACK_MAX_CONFIDENCE = 0.5;

export interface FallbackRequest {
  /** `judgment_only` for a known sender whose email its parser couldn't read: no facts are taken from the AI. */
  mode: 'full' | 'judgment_only';
  /** The parser that recognized the sender (`judgment_only`). */
  parserId?: string;
  /** Redacted (`redactForAi`). */
  subject: string;
  /** Redacted, at most MAX_FALLBACK_TEXT characters. The amount check runs against the subject and this text. */
  text: string;
  truncated: boolean;
  /** The original sender as a class, never an address: the owner (a note to themself), or the sender's domain. */
  sender: { kind: 'owner' } | { kind: 'other'; domain: string };
  /** For a forward: whether the owner forwarded it. */
  forwardedBy?: 'owner' | 'other';
  /** Receive time and its New York date: "today" in a note means this date. */
  sentAt: string;
  sentDate: LocalDate;
  /** For a forward: the original message's New York date, when readable. */
  originalDate?: LocalDate;
}

export interface FallbackContext {
  selfEmails: readonly string[];
  names: RedactionNames;
}

const domainOf = (address: string) => address.trim().toLowerCase().split('@').pop() ?? '';

/** What to ask the AI about an unparsed message (call `isAccountSecurityMail` first: those never go). */
export function fallbackRequest(
  view: MessageView,
  parserId: string | undefined,
  ctx: FallbackContext,
): FallbackRequest {
  const self = new Set(ctx.selfEmails.map((e) => e.trim().toLowerCase()));
  const text = redactForAi(view.text, ctx.names);
  return {
    mode: parserId === undefined ? 'full' : 'judgment_only',
    ...(parserId === undefined ? {} : { parserId }),
    subject: redactForAi(view.subject, ctx.names),
    text: text.slice(0, MAX_FALLBACK_TEXT),
    truncated: text.length > MAX_FALLBACK_TEXT,
    sender: self.has(view.from.trim().toLowerCase())
      ? { kind: 'owner' }
      : { kind: 'other', domain: redactDomain(domainOf(view.from), ctx.names) },
    ...(view.forwarded ? { forwardedBy: self.has(view.envelopeFrom) ? ('owner' as const) : ('other' as const) } : {}),
    sentAt: new Date(view.internalDate).toISOString(),
    sentDate: localDateOf(view.internalDate),
    ...(view.originalDate === undefined ? {} : { originalDate: view.originalDate }),
  };
}

const AMOUNT_IN_QUOTE_RE = /\d[\d,]*(?:\.\d{1,2})?/g;

/**
 * Cents for an amount the AI quoted, only if the quote is an amount and appears **as a whole token** in `text`:
 * `"15"` matches "paid 15 dollars" and "$15" but not "150", "15.75", "15th", "11/15/2026", "1:15 PM", "UA15" or
 * "order #15". Words around the number in the quote (`$`, "dollars") are allowed; a second number is not.
 */
export function amountFromQuote(quote: string, text: string): number | undefined {
  const numbers = quote.match(AMOUNT_IN_QUOTE_RE) ?? [];
  const core = numbers[0]?.replace(/,+$/, '');
  if (core === undefined || numbers.length !== 1) return undefined;
  const cents = parseMoneyToCents(core);
  if (cents === undefined || cents <= 0) return undefined;
  const escaped = core.replace(/\./g, '\\.');
  // Not part of a word, code, date, time or longer number on either side (a `$` before is fine).
  const token = new RegExp(`(?<![\\p{L}\\p{N}.,/:#-])${escaped}(?![\\p{L}\\p{N}/:]|[.,]\\d)`, 'gu');
  const hasCents = core.includes('.');
  const yearLike = !hasCents && /^(19|20)\d\d$/.test(core);
  for (const m of text.matchAll(token)) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    const money = hasCents || /\$\s?$/.test(before);
    // "2026" or the "20" of "Nov 20" is a date, unless it is written as money.
    if (!money && (yearLike || MONTH_BEFORE_RE.test(before))) continue;
    return cents;
  }
  return undefined;
}

const MONTH_BEFORE_RE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+$/i;

const review = (message: string): Warning => ({ code: 'needs_review', message });

/**
 * The draft for a fallback answer, or `undefined` when the email isn't budget-related (no suggestion; the email
 * stays in "Needs attention").
 */
export function fallbackDraft(x: FallbackExtraction, req: FallbackRequest): Draft | undefined {
  if (!x.relevant) return undefined;
  const confidence = Math.min(x.confidence, FALLBACK_MAX_CONFIDENCE);
  const judgment = {
    description: x.description,
    category: x.category,
    ...(x.period === undefined ? {} : { period: x.period }),
  };
  if (req.mode === 'judgment_only') {
    return {
      kind: 'fallback',
      operations: [],
      draftRow: judgment,
      warnings: [
        review(
          `the ${req.parserId ?? 'matching'} parser couldn't read this email: enter the amount, date, tab and method ` +
            'by hand (the parser may need updating)',
        ),
      ],
      confidence,
    };
  }

  const warnings: Warning[] = [review('suggested by the AI from an email no parser handles: check every field')];
  let priceCents: number | undefined;
  if (x.amountText === undefined) warnings.push(review('no amount found: enter it by hand'));
  else {
    // The AI saw the subject too (owner notes often put the amount there).
    priceCents = amountFromQuote(x.amountText, `${req.subject}\n${req.text}`);
    if (priceCents === undefined) warnings.push(review('the amount the AI found is not in the email text: enter it'));
  }
  let date: LocalDate | undefined;
  if (x.date === undefined) warnings.push(review('no date found: enter it by hand'));
  else if (
    compareLocalDates(x.date, addDays(req.sentDate, -FALLBACK_DATE_LOOKBACK_DAYS)) < 0 ||
    compareLocalDates(x.date, addDays(req.sentDate, 1)) > 0
  ) {
    warnings.push(review('the date the AI found is far from when the email was sent: check it'));
  } else date = x.date;
  if (x.tabKey === undefined) warnings.push(review('whose spending this is is unclear: pick the tab'));
  if (x.method === undefined) warnings.push(review('no payment method found: pick one'));

  if (x.tabKey !== undefined && date !== undefined && priceCents !== undefined && x.method !== undefined) {
    const op: Operation = {
      type: 'append',
      tabKey: x.tabKey,
      row: { date, ...judgment, method: x.method, priceCents },
    };
    return { kind: 'fallback', operations: [op], warnings, confidence };
  }
  const draftRow: DraftRow = {
    ...(x.tabKey === undefined ? {} : { tabKey: x.tabKey }),
    ...(date === undefined ? {} : { date }),
    ...judgment,
    ...(x.method === undefined ? {} : { method: x.method }),
    ...(priceCents === undefined ? {} : { priceCents }),
  };
  return { kind: 'fallback', operations: [], draftRow, warnings, confidence };
}
