/**
 * Parser registry (docs/PARSERS.md): the first parser whose `matches` is true handles the message, so more specific
 * parsers come first. `parseMessage` never throws: no match → `unparsed: no_parser`; a parser that throws or returns
 * an invalid event → `unparsed: parser_error`.
 */
import { ParseResult, type DecodedMessage } from '@budget-helper/contracts';
import { bofaCardParser } from './bofa-card.js';
import { calcioUpdateParser } from './calcio-update.js';
import { unwrapForwarded } from './forwarded.js';
import { targetCardParser } from './target-card-forwarded.js';
import type { EmailParser, MessageView, ParserContext } from './types.js';
import { venmoParser } from './venmo.js';
import { wellsFargoCardParser } from './wellsfargo-card.js';

export function buildParserRegistry(ctx: ParserContext): readonly EmailParser[] {
  // Most specific first: each card/Venmo parser matches a fixed sender; calcio is the owner's own address.
  return [targetCardParser, wellsFargoCardParser, bofaCardParser, venmoParser, calcioUpdateParser(ctx)];
}

export function parseView(view: MessageView, registry: readonly EmailParser[]): ParseResult {
  const parser = registry.find((p) => {
    try {
      return p.matches(view);
    } catch {
      return false;
    }
  });
  if (!parser) return { kind: 'unparsed', reason: 'no_parser' };
  try {
    const checked = ParseResult.safeParse({ ...parser.parse(view), parserId: parser.id });
    return checked.success ? checked.data : { kind: 'unparsed', parserId: parser.id, reason: 'parser_error' };
  } catch {
    return { kind: 'unparsed', parserId: parser.id, reason: 'parser_error' };
  }
}

/** Unwrap forwards, pick a parser and parse. Never throws. */
export function parseMessage(msg: DecodedMessage, registry: readonly EmailParser[]): ParseResult {
  let view: MessageView;
  try {
    view = unwrapForwarded(msg);
  } catch {
    return { kind: 'unparsed', reason: 'parser_error' };
  }
  return parseView(view, registry);
}
