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
/** "ending in 1234", "card ending with: 1234", "acct # 1234", "last 4 digits 1234". */
const LAST4_CUE_RE =
  /\b(ending(?: in| with)?|ends in|last (?:4|four)(?: digits)?|account|acct|card)(\s*(?:#|no\.?|number)?\s*[:-]?\s*)[xX*•.…]*\s?\d{4}(?!\d)/gi;
/** "x1234", "****1234", "...1234", "•••• 1234". */
const LAST4_MASKED_RE = /(?:[xX*•]{1,}|\.{2,}|…)\s?\d{4}(?!\d)/g;
/** 6+ digits that aren't an amount (no `$` before, no decimals after): account numbers, codes, references. */
const DIGITS_RE = /(?<![\d$.,])\d{6,}(?![\d]|[.,]\d)/g;

/** Whole-word, case-insensitive matcher for a name (or name part), after accent removal. */
function wordRe(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s\\p{P}]+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
}

/** Full names and their parts of 3+ letters, longest first, each with the mask to use. */
function nameMasks(names: RedactionNames): { re: RegExp; mask: string }[] {
  const byTerm = new Map<string, Set<string>>();
  const add = (list: readonly string[], mask: string) => {
    for (const raw of list) {
      const full = normalizePersonName(raw);
      if (full === '') continue;
      for (const term of [full, ...full.split(' ').filter((p) => p.length >= 3)]) {
        byTerm.set(term, (byTerm.get(term) ?? new Set()).add(mask));
      }
    }
  };
  add(names.selfNames, MASK.owner);
  add(names.partnerNames, MASK.partner);
  return [...byTerm.entries()]
    .sort(([a], [b]) => b.length - a.length)
    .map(([term, masks]) => {
      const [only] = [...masks];
      // A part both people share (a surname) can't say who is meant.
      return { re: wordRe(term), mask: masks.size === 1 && only !== undefined ? only : MASK.person };
    });
}

/** The text with private values masked (see the file comment). */
export function redactForAi(text: string, names: RedactionNames): string {
  let out = stripAccents(text)
    .replace(URL_RE, MASK.link)
    .replace(EMAIL_RE, MASK.email)
    .replace(CARD_RE, MASK.card)
    .replace(DIGITS_RE, MASK.number)
    .replace(PHONE_RE, MASK.phone)
    .replace(LAST4_CUE_RE, (_m, cue: string, sep: string) => `${cue}${sep}${MASK.last4}`)
    .replace(LAST4_MASKED_RE, MASK.last4);
  for (const { re, mask } of nameMasks(names)) out = out.replace(re, mask);
  // "Jane Doe" with only parts listed would become "[partner] [partner]".
  return out.replace(/(\[(?:owner|partner|name)\])(?:\s+\1)+/g, '$1');
}
