/**
 * Golden tests (docs/PARSERS.md): every committed fixture under `packages/domain/test/fixtures/<parser-id>/<case>/`
 * must parse to its `expected.json`, and must be handled by the parser named by its folder.
 * Fixtures are loaded with Vite's `import.meta.glob` (the domain package does no file I/O, even in tests).
 */
import { DecodedMessage, ParseResult } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { buildParserRegistry, parseMessage } from './registry.js';

// `import.meta.glob` is a Vite/Vitest compile-time API; it must be written literally (Vite rewrites the call). It is
// deliberately NOT declared globally, so production code in this package can't typecheck against it.
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- typed by the annotation below
const files: Record<string, string> =
  // @ts-expect-error -- provided by Vite at test time only
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- see above
  import.meta.glob('../../test/fixtures/*/*/*', { query: '?raw', import: 'default', eager: true });

interface Case {
  parserId: string;
  name: string;
  files: Partial<Record<string, string>>;
}

const cases = new Map<string, Case>();
for (const [path, content] of Object.entries(files)) {
  const m = /fixtures\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
  if (!m?.[1] || !m[2] || !m[3]) continue;
  const key = `${m[1]}/${m[2]}`;
  const c = cases.get(key) ?? { parserId: m[1], name: m[2], files: {} };
  c.files[m[3]] = content;
  cases.set(key, c);
}

// Synthetic config matching the scrubber's placeholders (scripts/lib/scrub.ts).
const registry = buildParserRegistry({ selfEmails: ['you@example.com'], calcioSubject: /^\s*calcio update\s*$/i });

function decoded(c: Case): DecodedMessage {
  const headers = JSON.parse(c.files['headers.json'] ?? '{}') as Record<string, unknown>;
  return DecodedMessage.parse({
    ...headers,
    ...(c.files['body.html'] === undefined ? {} : { html: c.files['body.html'] }),
    ...(c.files['body.txt'] === undefined ? {} : { text: c.files['body.txt'] }),
  });
}

describe('golden fixtures', () => {
  it('finds the committed fixtures', () => {
    expect(cases.size).toBeGreaterThanOrEqual(26);
  });

  for (const [key, c] of [...cases].sort(([a], [b]) => a.localeCompare(b))) {
    it(key, () => {
      expect(c.files['expected.json'], `${key} has no expected.json`).toBeDefined();
      const expected = ParseResult.parse(JSON.parse(c.files['expected.json'] ?? 'null'));
      const actual = parseMessage(decoded(c), registry);
      expect(actual).toEqual(expected);
      if (actual.kind !== 'unparsed') expect(actual.parserId).toBe(c.parserId);
    });
  }
});
