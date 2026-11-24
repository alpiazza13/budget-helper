/**
 * Redaction of email text before it goes to the AI fallback (DESIGN §12, ADR-0018). Pure.
 *
 * Masks links, email addresses, card numbers and last-4 digits, phone numbers, long digit runs (account numbers, verification
 * codes) and the configured names of the owner and partner (decision A1: replaced by their role, so the AI still
 * sees "[partner] sent you $40"). Amounts (`$15`, `15.00`, `1,234.56`), dates and years are kept: the fallback
 * needs them, and its amount is checked against this redacted text.
 *
 * Accents are removed from the whole text first, so names match whatever accents an email uses.
 */
import { normalizePersonName } from './routing.js';

export interface RedactionNames {
  selfNames: readonly string[];
  partnerNames: readonly string[];
}

export const MASK = {
  link: '[link]',
  email: '[email]',
  card: '[card number]',
  phone: '[phone]',
  last4: '[last4]',
  number: '[number]',
  owner: '[owner]',
  partner: '[partner]',
  person: '[name]',
} as const;

const stripAccents = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFC');

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'()[\]]+/gi;
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/giu;
/** 13–19 digits, optionally grouped by spaces or dashes (card numbers). */
const CARD_RE = /(?<![\d$])\d(?:[ -]?\d){12,18}(?!\d)/g;
/** US-style phone numbers: 212-555-1234, (212) 555 1234, +1 212.555.1234. */
const PHONE_RE = /(?<![\d$])(?:\+?1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4}(?![\d]|[.,]\d)/g;
/**
 * "ending in 1234", "card ending with: 1234", "acct # 1234", "last 4 digits 1234", "Mastercard 1234",
 * "Visa (1234)". Not an amount: "account: 1250.00" keeps its value.
 */
const LAST4_CUE_RE =
  /\b(ending(?: in| with)?|ends in|last (?:4|four)(?: digits)?|account|acct|card|mastercard|visa|amex|american express|discover|debit|credit)(\s*(?:#|no\.?|number)?\s*[:-]?\s*\(?)[xX*•.…]*\s?\d{4}(?![\d]|[.,]\d)/gi;
/** "x1234", "****1234", "...1234", "•••• 1234"; not "Tax 1200.00", "Box 1234" or a dot leader before an amount. */
const LAST4_MASKED_RE = /(?:(?<!\p{L})[xX]+|[*•]+|\.{2,}|…)\s?\d{4}(?![\d]|[.,]\d)/gu;
/** 6+ digits that aren't an amount (no `$` before, no decimals after): account numbers, codes, references. */
const DIGITS_RE = /(?<![\d$.,])\d{6,}(?![\d]|[.,]\d)/g;

type MaskName = keyof typeof MASK;
const MASK_NAMES = Object.keys(MASK) as MaskName[];
/**
 * While redacting, a mask is a placeholder made of private-use characters and a digit-free index, never letters or
 * digits, so later patterns (a name part like "name", a digit run) can't match inside an inserted mask. The
 * placeholders become the bracketed words at the end.
 */
const placeholder = (m: MaskName) => `\uE000${'\uE002'.repeat(MASK_NAMES.indexOf(m) + 1)}\uE001`;
const PLACEHOLDER_RE = /\uE000(\uE002+)\uE001/g;

/**
 * Name parts that are also words dates and amounts depend on ("May 5", "Total Price $12"): never masked on their own
 * (the full name still is). A trade-off: such a part alone ("Hi May,") reaches the AI.
 */
const COMMON_WORDS = new Set([
  ...['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november'],
  ...['december', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
  ...['amount', 'bank', 'bill', 'card', 'cash', 'chase', 'credit', 'debit', 'pay', 'price', 'total'],
]);

/** Full names and their parts of 3+ letters (except COMMON_WORDS), each mapped to the mask to use. */
function nameTerms(names: RedactionNames): Map<string, MaskName> {
  const byTerm = new Map<string, Set<MaskName>>();
  const add = (list: readonly string[], mask: MaskName) => {
    for (const raw of list) {
      const full = normalizePersonName(raw);
      if (full === '') continue;
      const parts = full.split(' ').filter((p) => p.length >= 3 && !COMMON_WORDS.has(p));
      for (const term of [full, ...parts]) {
        byTerm.set(term, (byTerm.get(term) ?? new Set()).add(mask));
      }
    }
  };
  add(names.selfNames, 'owner');
  add(names.partnerNames, 'partner');
  const out = new Map<string, MaskName>();
  for (const [term, masks] of byTerm) {
    const [only] = [...masks];
    // A part both people share (a surname) can't say who is meant.
    out.set(term, masks.size === 1 && only !== undefined ? only : 'person');
  }
  return out;
}

/** One whole-word, case-insensitive pattern for every name term, longest first, so each spot is replaced once. */
function namesRe(terms: Map<string, MaskName>): RegExp | undefined {
  if (terms.size === 0) return undefined;
  const alternatives = [...terms.keys()]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s\\p{P}]+'));
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
}

/**
 * A sender domain as the AI may see it: `[personal domain]` if it contains a configured name part (e.g. a partner's
 * own `janedoe.com`), otherwise unchanged (`zelle.example`, `gmail.com`).
 */
export function redactDomain(domain: string, names: RedactionNames): string {
  const compact = stripAccents(domain)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const parts = [...names.selfNames, ...names.partnerNames].flatMap((n) =>
    normalizePersonName(n)
      .split(' ')
      .filter((p) => p.length >= 3 && !COMMON_WORDS.has(p)),
  );
  return parts.some((p) => compact.includes(p.replace(/[^a-z0-9]/g, ''))) ? '[personal domain]' : domain;
}

/** The text with private values masked (see the file comment). */
export function redactForAi(text: string, names: RedactionNames): string {
  let out = stripAccents(text)
    .replace(URL_RE, placeholder('link'))
    .replace(EMAIL_RE, placeholder('email'))
    .replace(CARD_RE, placeholder('card'))
    .replace(DIGITS_RE, placeholder('number'))
    .replace(PHONE_RE, placeholder('phone'))
    .replace(LAST4_CUE_RE, (_m, cue: string, sep: string) => `${cue}${sep}${placeholder('last4')}`)
    .replace(LAST4_MASKED_RE, placeholder('last4'));
  const terms = nameTerms(names);
  const re = namesRe(terms);
  if (re) {
    out = out.replace(re, (match) => placeholder(terms.get(normalizePersonName(match)) ?? 'person'));
  }
  return (
    out
      .replace(PLACEHOLDER_RE, (_m, marks: string) => MASK[MASK_NAMES[marks.length - 1] ?? 'person'])
      // "Jane Doe" with only parts listed would become "[partner] [partner]".
      .replace(/(\[(?:owner|partner|name)\])(?:\s+\1)+/g, '$1')
  );
}
