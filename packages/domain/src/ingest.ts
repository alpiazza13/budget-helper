/**
 * Ingest filter (docs/PARSERS.md step 1): which inbox messages the app stores at all. Everything else is never
 * stored. Pure: config values are passed in.
 */
import type { MessageView } from './parsers/types.js';

export interface IngestConfig {
  /** INGEST_SENDERS */
  ingestSenders: readonly string[];
  /** SELF_EMAILS */
  selfEmails: readonly string[];
  /** CALCIO_SUBJECT_REGEX */
  calcioSubject: RegExp;
}

const lower = (list: readonly string[]) => new Set(list.map((s) => s.trim().toLowerCase()));

/**
 * True for a message from an allowlisted sender, or from the owner's own address when it is a forward of an
 * allowlisted sender (Target, Venmo) or a calcio log (not a forward, subject matches `CALCIO_SUBJECT_REGEX`).
 * Takes the unwrapped view, so the inner sender of a forward is already known.
 */
export function shouldIngest(view: MessageView, cfg: IngestConfig): boolean {
  const senders = lower(cfg.ingestSenders);
  if (senders.has(view.envelopeFrom)) return true;
  if (!lower(cfg.selfEmails).has(view.envelopeFrom)) return false;
  if (view.forwarded) return senders.has(view.from);
  // Never reuse a stateful (global/sticky) regex across calls.
  const subject = new RegExp(cfg.calcioSubject.source, cfg.calcioSubject.flags.replace(/[gy]/g, ''));
  return subject.test(view.subject);
}
