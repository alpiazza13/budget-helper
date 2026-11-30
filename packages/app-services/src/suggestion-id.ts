/**
 * Deterministic suggestion IDs. A suggestion's ID is derived from the message (and event) it was created from, so
 * reprocessing a message after a crash (suggestion created, email not yet stored) yields the SAME ID: sync looks it
 * up first and reuses the stored suggestion instead of making a second one (which, for an adjust-only reimbursement,
 * would reduce the original row twice). Only a hash collision would make the create fail with `AlreadyExistsError`.
 *
 * Still a ULID (CLAUDE.md conventions): the time part is the message's receive time (so IDs sort by email time, not
 * creation time), the 80 "random" bits are the low bits of two 64-bit FNV-1a hashes (different seeds) of
 * `messageId#eventIndex`. Not a security property, just a stable spread; Gmail message IDs are unique per mailbox.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_TIME = 2 ** 48 - 1;

function fnv1a64(input: string, seed: bigint): bigint {
  let h = seed;
  for (const byte of utf8(input)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h;
}

/** UTF-8 bytes without TextEncoder (app-services has no DOM/Node types). */
function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

function base32(value: bigint, chars: number): string {
  let out = '';
  let v = value;
  for (let i = 0; i < chars; i++) {
    out = (CROCKFORD[Number(v & 31n)] ?? '0') + out;
    v >>= 5n;
  }
  return out;
}

/** The ULID of the suggestion made from event `eventIndex` of message `messageId` received at `internalDate`. */
export function suggestionIdFor(messageId: string, eventIndex: number, internalDate: number): string {
  return idFor(`${messageId}#${String(eventIndex)}`, internalDate);
}

/**
 * The ULID of the `manual` suggestion made from message `messageId` ("Add to budget", item 5 before Stage 8; ADR-0025).
 * One per email: a double click or a retry after a crash finds the suggestion an earlier attempt created instead of
 * making a second one. The `#manual` key never collides with sync's `#<eventIndex>` keys.
 */
export function manualSuggestionIdFor(messageId: string, internalDate: number): string {
  return idFor(`${messageId}#manual`, internalDate);
}

function idFor(key: string, internalDate: number): string {
  if (!Number.isSafeInteger(internalDate) || internalDate < 0 || internalDate > MAX_TIME) {
    throw new RangeError('internalDate out of ULID range');
  }
  const hash = (fnv1a64(key, 0xcbf29ce484222325n) << 64n) | fnv1a64(key, 0x84222325cbf29ce4n);
  return base32(BigInt(internalDate), 10) + base32(hash, 16);
}
