/**
 * Parser registry (docs/PARSERS.md): the first parser whose `matches` is true handles the message, so more specific
 * parsers come first. `parseMessage` never throws: no match → `unparsed: no_parser`; a parser that throws or returns
 * an invalid event → `unparsed: parser_error`.
 */
import { ParseResult, type DecodedMessage } from '@budget-helper/contracts';
import { calcioUpdateParser } from './calcio-update.js';
import { unwrapForwarded } from './forwarded.js';
import type { EmailParser, MessageView, ParserContext } from './types.js';

export function buildParserRegistry(ctx: ParserContext): readonly EmailParser[] {
  return [calcioUpdateParser(ctx)];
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
