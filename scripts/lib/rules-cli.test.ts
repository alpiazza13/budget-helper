import { VersionConflictError } from '@budget-helper/app-services';
import type { ParsingRules } from '@budget-helper/contracts';
import { describe, expect, it } from 'vitest';
import { runRulesCommand } from './rules-cli.js';

function repo() {
  const versions: ParsingRules[] = [];
  let conflict = false;
  return {
    versions,
    conflictNext: () => {
      conflict = true;
    },
    rules: {
      getActive: () => Promise.resolve(versions.find((v) => v.active)),
      list: () => Promise.resolve([...versions].reverse()),
      createVersion(input: { text: string; createdBy: string; createdAt: string }) {
        if (conflict) return Promise.reject(new VersionConflictError('ParsingRules'));
        for (const v of versions) v.active = false;
        const next: ParsingRules = { ruleset: 'default', version: versions.length + 1, active: true, ...input };
        versions.push(next);
        return Promise.resolve(next);
      },
    },
  };
}

const files: Record<string, string> = {
  'my-rules.md': 'Coffee is Coffee.\nSubway: weekly period.',
  'empty.md': '  \n',
};
const deps = (r: ReturnType<typeof repo>) => ({
  rules: r.rules,
  readFile: (p: string) => files[p],
  now: () => new Date('2026-11-23T12:00:00.000Z'),
});

describe('rules:set', () => {
  it('stores the file as the next active version, then reports "unchanged" for the same text', async () => {
    const r = repo();
    const out = await runRulesCommand('set', { positionals: ['my-rules.md'], text: false }, deps(r));
    expect(out.code).toBe(0);
    expect(out.lines[0]).toMatch(/^Rules version 1, set 2026-11-23T12:00:00.000Z by cli, \d+ bytes, 2 line\(s\)/);
    expect(r.versions[0]).toMatchObject({ version: 1, active: true, createdBy: 'cli' });

    const again = await runRulesCommand('set', { positionals: ['my-rules.md'], text: false }, deps(r));
    expect(again.lines).toEqual(['Unchanged: version 1 is still active.']);
    expect(r.versions).toHaveLength(1);
  });

  it('refuses missing, unreadable or empty files, and reports a concurrent version', async () => {
    const r = repo();
    expect((await runRulesCommand('set', { positionals: [], text: false }, deps(r))).code).toBe(1);
    expect((await runRulesCommand('set', { positionals: ['nope.md'], text: false }, deps(r))).lines[0]).toMatch(
      /Can't read/,
    );
    expect((await runRulesCommand('set', { positionals: ['empty.md'], text: false }, deps(r))).lines[0]).toMatch(
      /empty/,
    );
    r.conflictNext();
    const out = await runRulesCommand('set', { positionals: ['my-rules.md'], text: false }, deps(r));
    expect(out).toMatchObject({ code: 1, lines: [expect.stringMatching(/same moment/) as string] });
  });
});

describe('rules:show', () => {
  it('describes the active version, and prints the text only with --text', async () => {
    const r = repo();
    expect((await runRulesCommand('show', { positionals: [], text: false }, deps(r))).lines[0]).toMatch(/No rules/);
    await runRulesCommand('set', { positionals: ['my-rules.md'], text: false }, deps(r));
    const plain = await runRulesCommand('show', { positionals: [], text: false }, deps(r));
    expect(plain.lines.join('\n')).not.toContain('Coffee');
    expect(plain.lines[0]).toMatch(/version 1.*\(1 version\(s\) in total\)/);
    const withText = await runRulesCommand('show', { positionals: [], text: true }, deps(r));
    expect(withText.lines.at(-1)).toBe(files['my-rules.md']);
  });

  it('rejects unknown commands with the usage', async () => {
    const out = await runRulesCommand('delete', { positionals: [], text: false }, deps(repo()));
    expect(out.code).toBe(1);
    expect(out.lines).toContain('Usage:');
  });
});
