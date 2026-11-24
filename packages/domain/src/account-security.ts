/**
 * Account-security mail (sign-in alerts, verification codes, password resets) is stored and shown under "Needs
 * attention", but **never sent to the AI** (owner decision, ADR-0018). Pure; matched on sender and subject.
 */
import type { MessageView } from './parsers/types.js';

/** Senders whose mail is about the account itself, never spending. Matched on the address's domain. */
const SECURITY_SENDER_DOMAINS = [
  'accounts.google.com',
  'appleid.apple.com',
  'id.apple.com',
  'accountprotection.microsoft.com',
  'account.microsoft.com',
];

const SECURITY_SUBJECT_RE =
  /\b(security alert|security code|verification code|verify your (?:email|account|identity|device)|sign[- ]?in (?:attempt|alert|code)|new sign[- ]?in|login (?:code|alert|attempt)|password (?:reset|change|changed)|reset your password|one[- ]time (?:pass)?code|passcode|2-step verification|two[- ]factor|2fa|confirm your (?:email|account)|was granted access|access to your (?:google )?account)\b/i;

const domainOf = (address: string) => address.trim().toLowerCase().split('@').pop() ?? '';

/** True for mail that must not reach the AI, from either the original sender or the forwarder. */
export function isAccountSecurityMail(view: Pick<MessageView, 'from' | 'envelopeFrom' | 'subject'>): boolean {
  const domains = [domainOf(view.from), domainOf(view.envelopeFrom)];
  if (domains.some((d) => SECURITY_SENDER_DOMAINS.includes(d))) return true;
  return SECURITY_SUBJECT_RE.test(view.subject);
}
