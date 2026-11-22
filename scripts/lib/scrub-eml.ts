/**
 * Decode a raw `.eml` and scrub it into the committed fixture shape (ADR-0014):
 * `headers.json` (DecodedMessage minus bodies), `body.html`, `body.txt`.
 * Bodies are decoded (quoted-printable, base64, RFC 2047 headers) BEFORE scrubbing, so private values can't hide
 * inside encoded text. Only From, To, Subject and Date survive; every other header is dropped.
 */
import PostalMime from 'postal-mime';
import type { Address } from 'postal-mime';
import { findSurvivors, scrubText, type ScrubConfig } from './scrub.js';

export interface FixtureHeaders {
  id: string;
  internalDate: number;
  from: string;
  to?: string;
  subject: string;
  date?: string;
}

export type ScrubbedFixture =
  | { ok: true; headers: FixtureHeaders; html?: string; text?: string }
  | { ok: false; survivors: string[] }
  | { ok: false; error: 'no_date' };

function formatAddress(a: Address): string {
  if (a.address === undefined) return [a.name, ...a.group.map(formatAddress)].join(', ');
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

/**
 * @param internalDate Gmail's receive time (from the capture sidecar). Manual downloads have none: the Date header
 *   is used instead.
 */
export async function scrubEml(
  raw: Uint8Array,
  id: string,
  internalDate: number | undefined,
  cfg: ScrubConfig,
): Promise<ScrubbedFixture> {
  const email = await PostalMime.parse(raw);
  const dateHeader = email.headers.find((h) => h.key === 'date')?.value.trim();
  const when = internalDate ?? (dateHeader ? Date.parse(dateHeader) : NaN);
  if (!Number.isSafeInteger(when)) return { ok: false, error: 'no_date' };

  const s = (v: string) => scrubText(v, cfg);
  const headers: FixtureHeaders = {
    id,
    internalDate: when,
    from: s(email.from ? formatAddress(email.from) : ''),
    subject: s(email.subject ?? ''),
  };
  if (email.to?.length) headers.to = s(email.to.map(formatAddress).join(', '));
  if (dateHeader) headers.date = s(dateHeader);
  const html = email.html === undefined ? undefined : s(email.html);
  const text = email.text === undefined ? undefined : s(email.text);

  // internalDate is a timestamp (13 digits), not a private value: check only the text fields.
  const fields = [headers.from, headers.to ?? '', headers.subject, headers.date ?? '', html ?? '', text ?? ''];
  const survivors = findSurvivors(fields.join('\n'), cfg);
  if (survivors.length > 0) return { ok: false, survivors };
  return {
    ok: true,
    headers,
    ...(html === undefined ? {} : { html }),
    ...(text === undefined ? {} : { text }),
  };
}
