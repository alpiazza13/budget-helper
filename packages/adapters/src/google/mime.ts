/**
 * Raw RFC 822 bytes → `DecodedMessage` (the parsers' input), with the same decoder (postal-mime, pinned in the pnpm
 * catalog) and header formatting the fixture scrubber uses (`scripts/lib/scrub-eml.ts`, ADR-0014/0016). Parsers
 * therefore see production mail exactly as their golden tests see the fixtures; `scripts/lib/scrub-eml.test.ts`
 * checks the two agree.
 */
import { DecodedMessage } from '@budget-helper/contracts';
import PostalMime from 'postal-mime';
import type { Address } from 'postal-mime';

/** `Name <address>`, or the bare address; a group becomes its members, comma-separated. */
export function formatMailbox(a: Address): string {
  if (a.address === undefined) return a.group.map(formatMailbox).join(', ');
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

/**
 * Decode one message. Only From, To, Subject and Date are kept from the headers. Throws only if the result fails the
 * `DecodedMessage` schema (e.g. an empty id), never with message content in the error.
 */
export async function decodeRawMessage(raw: Uint8Array, id: string, internalDate: number): Promise<DecodedMessage> {
  const email = await PostalMime.parse(raw);
  const date = email.headers.find((h) => h.key === 'date')?.value.trim();
  const candidate: Record<string, unknown> = {
    id,
    internalDate,
    from: email.from ? formatMailbox(email.from) : '',
    subject: email.subject ?? '',
  };
  if (email.to?.length) candidate.to = email.to.map(formatMailbox).join(', ');
  if (date) candidate.date = date;
  if (email.html !== undefined) candidate.html = email.html;
  if (email.text !== undefined) candidate.text = email.text;
  const parsed = DecodedMessage.safeParse(candidate);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? 'message')))].join(', ');
    throw new Error(`decoded message failed validation (${fields})`);
  }
  return parsed.data;
}
