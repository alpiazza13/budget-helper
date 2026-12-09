/** Text helpers shared by the parsers. Pure; no DOM. */

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
};

/** Decode HTML character references (numeric and the common named ones). Unknown entities are left as-is. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? m;
  });
}

/** Collapse runs of spaces/tabs (incl. NBSP and zero-width chars) on each line, trim lines, drop blank-line runs. */
export function tidyLines(s: string): string {
  return s
    .replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t\u00a0\u2007\u202f]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const BLOCK_END = /<\/(?:p|div|tr|li|h[1-6]|table|blockquote|section|header|footer)\s*>/gi;

/** A readable plain-text rendering of an HTML body: block boundaries become newlines, tags are dropped. */
export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(BLOCK_END, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return tidyLines(decodeEntities(stripped));
}

/** Plain text of a message: the text part when it has content, otherwise the HTML rendered as text. */
export function bodyText(msg: { text?: string | undefined; html?: string | undefined }): string {
  const text = msg.text === undefined ? '' : tidyLines(msg.text);
  if (text.length > 0) return text;
  return msg.html === undefined ? '' : htmlToText(msg.html);
}

/** `Name <addr@x>`, `"Name" <addr@x>` or `addr@x` → lowercased address and optional display name. */
export function parseMailbox(header: string): { address: string; name?: string } | undefined {
  const angle = /^\s*(?:"?([^"<]*?)"?\s*)?<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(header);
  if (angle?.[2]) {
    const name = angle[1]?.trim();
    return name ? { address: angle[2].toLowerCase(), name } : { address: angle[2].toLowerCase() };
  }
  const bare = /^\s*([^\s<>"]+@[^\s<>"]+)\s*$/.exec(header);
  return bare?.[1] ? { address: bare[1].toLowerCase() } : undefined;
}

/**
 * The addresses in an address-list header (`To:`), lowercased, without duplicates: `A <a@x>, "Last, First" <b@y>,
 * c@z` → `[a@x, b@y, c@z]`. Quoted display names are dropped first, so a comma or `@` inside one can't split or fake
 * an address.
 */
export function parseAddressList(header: string | undefined): string[] {
  if (header === undefined) return [];
  const unquoted = header.replace(/"(?:[^"\\]|\\.)*"/g, ' ');
  const found = new Set<string>();
  for (const m of unquoted.matchAll(/<\s*([^<>\s]+@[^<>\s]+)\s*>|([^\s<>",;:()]+@[^\s<>",;:()]+)/g)) {
    const address = (m[1] ?? m[2] ?? '').toLowerCase();
    if (address !== '') found.add(address);
  }
  return [...found];
}

/** The lowercased domain of an address (`x@Mail.Example.com` → `mail.example.com`); the whole text if it has no `@`. */
export const domainOf = (address: string): string => address.trim().toLowerCase().split('@').pop() ?? '';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The calendar date in a human date line such as `Mon, Nov 10, 2026 at 9:15 PM` or `November 10, 2026 at …`.
 * The time and any zone are ignored: the date is taken as written (forwarded headers are rendered in the
 * forwarder's time zone, assumed to be New York). Returns `undefined` if no valid date is found.
 */
export function monthNameDate(s: string): { year: number; month: number; day: number } | undefined {
  const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(s);
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  const month = MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)) + 1;
  return { year: Number(m[3]), month, day: Number(m[2]) };
}
