/**
 * "Add to budget" from an email in Needs attention (item 5 before Stage 8, owner decision D1): the facts the row form
 * is prefilled with. Pure code, never the AI (CLAUDE.md rule 4): the email's New York date, and an amount only when
 * the email shows exactly one amount written as money. Everything else is typed by the user.
 */
import type { DraftRow } from '@budget-helper/contracts';
import { localDateOf } from './dates.js';
import { parseMoneyToCents } from './money.js';

/**
 * A number not part of a word, code, date, time or longer number (the same boundaries as `amountFromQuote`), with an
 * optional `$` before it and optional cents after it. Only a `$` or exactly two decimals make it money.
 */
const AMOUNT_RE = /(?<![\p{L}\p{N}.,/:#$-])(\$\s?)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?![\p{L}\p{N}/:]|[.,]\d)/gu;

/**
 * Cents of the one amount written as money (`$45`, `$ 45.00`, `45.00`, `$1,234.56`) in the given texts, or
 * `undefined` when there is none or there are several different ones (the same amount repeated, e.g. in the subject
 * and the body, counts once). Plain numbers (`45`, `2026`, `11/28`, `1:15`, `#1234`) never count, and a `$`
 * preceded by `-` or a letter (`-$45`, `US$45`) isn't taken either: when in doubt, the field stays empty.
 */
export function singleMoneyAmount(...texts: readonly string[]): number | undefined {
  const found = new Set<number>();
  for (const text of texts) {
    for (const m of text.matchAll(AMOUNT_RE)) {
      // Money only with a `$` or exactly two decimals (`$4.5` and `4.5` never match: the lookahead refuses `.5`).
      if (m[1] === undefined && m[3] === undefined) continue;
      const value = parseMoneyToCents(`${m[2] ?? ''}${m[3] ?? ''}`);
      if (value === undefined || value <= 0) continue;
      found.add(value);
      if (found.size > 1) return undefined;
    }
  }
  const [only] = found;
  return only;
}

/** The prefilled row of a `manual` suggestion: the email's New York send date, plus the one money amount if any. */
export function manualDraft(email: { internalDate: number; subject: string; text: string }): DraftRow {
  const priceCents = singleMoneyAmount(email.subject, email.text);
  return {
    date: localDateOf(email.internalDate),
    ...(priceCents === undefined ? {} : { priceCents }),
  };
}
