/**
 * Private values read from parsed env files, shared by the fixture scrubber (`scrub.ts`) and the private gitleaks
 * rules (`gitleaks-rules.ts`), so both always look for the same values. Pure: no I/O, never prints a value.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** A comma-separated env value as a list, entries trimmed, blanks dropped. */
export const splitList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

/**
 * The card last-4s in `CARD_ROUTES` (keys like `issuer:1111`), sorted by key, no repeats. Blank or missing gives `[]`;
 * invalid JSON throws a value-free error.
 */
export function cardLast4s(env: Env): string[] {
  if (!env.CARD_ROUTES?.trim()) return [];
  let routes: unknown;
  try {
    routes = JSON.parse(env.CARD_ROUTES);
  } catch {
    throw new Error('CARD_ROUTES is not valid JSON (run `pnpm config:check`).');
  }
  const last4s: string[] = [];
  if (routes && typeof routes === 'object') {
    for (const key of Object.keys(routes).sort()) {
      const m = /:(\d{4})$/.exec(key);
      if (m?.[1] && !last4s.includes(m[1])) last4s.push(m[1]);
    }
  }
  return last4s;
}
