/**
 * UTF-8 bytes → string without `TextDecoder` (app-services has no DOM/Node types; see `suggestion-id.ts`). Used to
 * read a stored email's text part for the "Add to budget" prefill. Invalid or truncated sequences become U+FFFD, like
 * `TextDecoder`'s default.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i] ?? 0;
    if (b < 0x80) {
      out.push(String.fromCharCode(b));
      i++;
      continue;
    }
    // WHATWG's decoder: the first continuation byte's range excludes overlongs, surrogates and > U+10FFFF.
    let need: number;
    let cp: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) {
      need = 1;
      cp = b & 0x1f;
    } else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      cp = b & 0x0f;
      if (b === 0xe0) lo = 0xa0;
      if (b === 0xed) hi = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      cp = b & 0x07;
      if (b === 0xf0) lo = 0x90;
      if (b === 0xf4) hi = 0x8f;
    } else {
      out.push('�');
      i++;
      continue;
    }
    let j = 1;
    for (; j <= need; j++) {
      const c = bytes[i + j];
      if (c === undefined || c < lo || c > hi) break;
      lo = 0x80;
      hi = 0xbf;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (j <= need) {
      // One replacement for the bytes read so far; the offending byte starts the next sequence.
      out.push('�');
      i += j;
      continue;
    }
    out.push(String.fromCodePoint(cp));
    i += need + 1;
  }
  return out.join('');
}
