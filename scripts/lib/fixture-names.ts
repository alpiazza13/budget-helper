/**
 * Readable fixture folder names (`fixtures-raw/names.txt`, gitignored): maps a captured message's Gmail ID to the case
 * name its committed fixture folder uses, so re-scrubbing rewrites `venmo/direct-request/` in place instead of creating
 * a new `venmo/<gmail-id>/` folder. Pure: no I/O.
 *
 * Format, one per line: `<gmail-id> => <case-name>`; `#` starts a comment line.
 */

const CASE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** Parse names.txt. Throws on a malformed line or duplicate, naming the line number only (never its content). */
export function parseFixtureNames(text: string): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const [id = '', name = ''] = line.split('=>').map((s) => s.trim());
    const key = id.toLowerCase();
    if (!CASE_NAME.test(key) || !CASE_NAME.test(name)) {
      throw new Error(`names.txt line ${i + 1}: expected "<gmail-id> => <case-name>" (lowercase letters, digits, -)`);
    }
    if (names.has(key)) throw new Error(`names.txt line ${i + 1}: duplicate Gmail ID`);
    if (used.has(name)) throw new Error(`names.txt line ${i + 1}: duplicate case name`);
    names.set(key, name);
    used.add(name);
  });
  return names;
}

/**
 * The fixture folder name and `headers.json` id for a captured message: the mapped case name (id `<group>-<case>`), or
 * the Gmail ID itself when it isn't mapped yet.
 */
export function fixtureName(
  group: string,
  gmailId: string,
  names: ReadonlyMap<string, string>,
): {
  folder: string;
  id: string;
  mapped: boolean;
} {
  const name = names.get(gmailId.toLowerCase());
  return name
    ? { folder: name, id: `${group}-${name}`, mapped: true }
    : { folder: gmailId, id: gmailId, mapped: false };
}
