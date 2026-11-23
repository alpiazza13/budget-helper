import type { LocalDate, ParseResult } from '@budget-helper/contracts';

/**
 * A message as the parsers see it: forwards already unwrapped (`unwrapForwarded`). For a direct message the
 * "inner" fields equal the envelope's.
 */
export interface MessageView {
  id: string;
  /** Gmail receive time, epoch ms. */
  internalDate: number;
  /** Envelope sender address, lowercased. For a forward this is whoever forwarded it. */
  envelopeFrom: string;
  /**
   * The envelope's `To:` addresses, lowercased. A Gmail auto-forward keeps the original `To:`, so for a "direct"
   * Venmo email this is the address the Venmo account notifies (DESIGN §7).
   */
  envelopeTo: string[];
  forwarded: boolean;
  /** Original sender address (lowercased) and display name. */
  from: string;
  fromName?: string;
  /** Original subject (without `Fwd:` for a forward). */
  subject: string;
  /** For a forward: the original message's date from the forwarded header block, if it could be read. */
  originalDate?: LocalDate;
  /** Plain text of the original message (for a forward: only the part after the forwarded header block). */
  text: string;
  /** The full HTML body, if any (for a forward it still includes the forwarding wrapper). */
  html?: string;
}

/** Values the parsers need from config, passed in so the domain does no config I/O. */
export interface ParserContext {
  /** The owner's own addresses (SELF_EMAILS), lowercased or not. */
  selfEmails: readonly string[];
  /** CALCIO_SUBJECT_REGEX. */
  calcioSubject: RegExp;
}

/** What a parser returns; the registry adds `parserId`. */
export type ParserOutput =
  | { kind: 'events'; events: Extract<ParseResult, { kind: 'events' }>['events'] }
  | { kind: 'ignored'; reason: Extract<ParseResult, { kind: 'ignored' }>['reason'] }
  | { kind: 'unparsed'; reason: Exclude<Extract<ParseResult, { kind: 'unparsed' }>['reason'], 'no_parser'> };

/**
 * docs/PARSERS.md "Parser contract". `matches` looks at sender/subject only. `parse` is pure: no AI, no I/O, and
 * format drift returns `unparsed` rather than throwing (the registry still catches anything thrown).
 */
export interface EmailParser {
  id: string;
  matches(view: MessageView): boolean;
  parse(view: MessageView): ParserOutput;
}
