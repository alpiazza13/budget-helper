/**
 * `unwrapForwarded`: turn a DecodedMessage into a MessageView, extracting the original From / Subject / Date and body
 * from a forwarded message (docs/PARSERS.md step 2). The envelope sender is kept separately because it decides
 * whose Venmo account a payment came from.
 *
 * Recognized forward markers: Gmail (`---------- Forwarded message ---------`) and Apple Mail
 * (`Begin forwarded message:`). The header block after the marker is read as `Key: value` lines.
 */
import type { DecodedMessage, LocalDate } from '@budget-helper/contracts';
import { isLocalDate } from '../dates.js';
import { bodyText, monthNameDate, parseAddressList, parseMailbox } from './text.js';
import type { MessageView } from './types.js';

const FORWARD_MARKER = /^(?:-{3,}\s*Forwarded message\s*-{3,}|Begin forwarded message:)\s*$/im;
const FWD_PREFIX = /^\s*(?:fwd?|fw)\s*:\s*/i;
const HEADER_LINE = /^(From|Date|Sent|Subject|To|Cc|Reply-To)\s*:\s*(.*)$/i;

interface ForwardedBlock {
  from?: string;
  date?: string;
  subject?: string;
  body: string;
}

/** Find the first forwarded header block in `text` and split out its headers and the body after it. */
export function findForwardedBlock(text: string): ForwardedBlock | undefined {
  const marker = FORWARD_MARKER.exec(text);
  if (!marker) return undefined;
  const lines = text.slice(marker.index + marker[0].length).split('\n');
  const block: ForwardedBlock = { body: '' };
  let i = 0;
  while (i < lines.length && (lines[i] ?? '').trim() === '') i++;
  let sawHeader = false;
  let lastKey: 'from' | 'date' | 'subject' | undefined;
  for (; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (line === '') {
      if (sawHeader) break;
      continue;
    }
    const h = HEADER_LINE.exec(line);
    if (!h?.[1]) {
      // Plain-text forwards wrap long header values (e.g. a Venmo subject) onto the next line.
      if (!sawHeader) break;
      if (lastKey) block[lastKey] = `${block[lastKey] ?? ''} ${line}`.trim();
      continue;
    }
    sawHeader = true;
    const key = h[1].toLowerCase();
    const value = (h[2] ?? '').trim();
    lastKey =
      key === 'from' ? 'from' : key === 'date' || key === 'sent' ? 'date' : key === 'subject' ? 'subject' : undefined;
    if (lastKey) block[lastKey] = value;
  }
  if (!sawHeader) return undefined;
  block.body = lines.slice(i).join('\n').trim();
  return block;
}

/**
 * Forwarded date lines are read as written, assuming New York. Gmail writes no zone; Apple Mail names one
 * (`… at 9:15:32 PM PST`). An explicit zone other than Eastern makes the calendar date unreliable near midnight,
 * so such a line is treated as unreadable.
 */
export function hasNonEasternZone(dateLine: string): boolean {
  const zones = dateLine.match(/\b(?:[A-Z]{2,4}T|UTC|GMT)\b|[+-]\d{2}:?\d{2}\b/g) ?? [];
  return zones.some((z) => !/^(?:E[SD]?T|-0[45]:?00)$/.test(z));
}

function toLocalDate(d: { year: number; month: number; day: number } | undefined): LocalDate | undefined {
  if (!d) return undefined;
  const s = `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
  return isLocalDate(s) ? s : undefined;
}

export function unwrapForwarded(msg: DecodedMessage): MessageView {
  const envelope = parseMailbox(msg.from);
  const envelopeFrom = envelope?.address ?? '';
  const envelopeTo = parseAddressList(msg.to);
  const text = bodyText(msg);
  const base: MessageView = {
    id: msg.id,
    internalDate: msg.internalDate,
    envelopeFrom,
    envelopeTo,
    forwarded: false,
    from: envelopeFrom,
    subject: msg.subject.trim(),
    text,
    ...(envelope?.name ? { fromName: envelope.name } : {}),
    ...(msg.html === undefined ? {} : { html: msg.html }),
  };

  const block = findForwardedBlock(text);
  const inner = block?.from ? parseMailbox(block.from) : undefined;
  if (!block || !inner) return base;

  const originalDate =
    block.date && !hasNonEasternZone(block.date) ? toLocalDate(monthNameDate(block.date)) : undefined;
  return {
    id: msg.id,
    internalDate: msg.internalDate,
    envelopeFrom,
    envelopeTo,
    forwarded: true,
    from: inner.address,
    subject: (block.subject ?? msg.subject.replace(FWD_PREFIX, '')).trim(),
    text: block.body,
    ...(inner.name ? { fromName: inner.name } : {}),
    ...(originalDate ? { originalDate } : {}),
    ...(msg.html === undefined ? {} : { html: msg.html }),
  };
}
