/**
 * Logic for `pnpm rules:set <file>` and `pnpm rules:show [--text]` (scripts/rules.ts): the owner's parsing rules,
 * stored in the DB with versions (DESIGN §5; ARCHITECTURE §4 `ParsingRules`). The rules file itself stays out of git
 * (`my-rules.md` is gitignored). The text is printed only with `--text`, since it may describe private habits.
 */
import { MAX_RULES_BYTES, utf8Length, type ParsingRules } from '@budget-helper/contracts';
import { VersionConflictError, type RulesRepo } from '@budget-helper/app-services';

export interface CliResult {
  code: 0 | 1;
  lines: string[];
}

const USAGE = [
  'Usage:',
  '  pnpm rules:set <file>      store the file as the next rules version and make it active',
  '  pnpm rules:show [--text]   show the active version (and its text with --text)',
  'Both accept --env <file> (default .env).',
];

const describe = (r: ParsingRules) =>
  `version ${r.version}, set ${r.createdAt} by ${r.createdBy}, ${utf8Length(r.text)} bytes, ${r.text.split('\n').length} line(s)`;

export async function runRulesCommand(
  command: string | undefined,
  args: { positionals: string[]; text: boolean },
  deps: {
    rules: Pick<RulesRepo, 'getActive' | 'list' | 'createVersion'>;
    /** File contents, or `undefined` if it can't be read. */
    readFile: (path: string) => string | undefined;
    now: () => Date;
  },
): Promise<CliResult> {
  const fail = (msg: string): CliResult => ({ code: 1, lines: [msg, ...USAGE] });

  switch (command) {
    case 'set': {
      const [path, ...extra] = args.positionals;
      if (path === undefined || extra.length > 0) return fail('rules:set takes exactly one file.');
      const text = deps.readFile(path);
      if (text === undefined) return fail(`Can't read ${path}.`);
      if (text.trim() === '') return fail(`${path} is empty.`);
      if (utf8Length(text) > MAX_RULES_BYTES) return fail(`${path} is larger than ${MAX_RULES_BYTES} bytes.`);
      const active = await deps.rules.getActive();
      if (active?.text === text) return { code: 0, lines: [`Unchanged: version ${active.version} is still active.`] };
      try {
        const created = await deps.rules.createVersion({
          text,
          createdBy: 'cli',
          createdAt: deps.now().toISOString(),
        });
        return {
          code: 0,
          lines: [
            `Rules ${describe(created)} is now active.`,
            'New suggestions use it from the next sync; existing ones keep the version they were made with.',
          ],
        };
      } catch (e) {
        if (e instanceof VersionConflictError) {
          return { code: 1, lines: ['Another rules version was created at the same moment. Run rules:set again.'] };
        }
        throw e;
      }
    }
    case 'show': {
      if (args.positionals.length > 0) return fail('rules:show takes no arguments.');
      const active = await deps.rules.getActive();
      if (!active) return { code: 0, lines: ['No rules set yet (suggestions record rulesVersion 0).'] };
      const versions = (await deps.rules.list()).length;
      const lines = [`Active rules: ${describe(active)} (${versions} version(s) in total).`];
      if (args.text) lines.push('', active.text);
      else lines.push('Add --text to print the text.');
      return { code: 0, lines };
    }
    default:
      return fail(command === undefined ? 'Missing command.' : `Unknown command: ${command}`);
  }
}
