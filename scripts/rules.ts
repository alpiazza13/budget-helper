/**
 * `pnpm rules:set <file>`, `pnpm rules:show [--text]` (both accept `--env <file>`). Manages the owner's parsing rules
 * that every AI request includes (DESIGN §5, §12). See scripts/lib/rules-cli.ts.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPersistence } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';
import { runRulesCommand } from './lib/rules-cli.js';

const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  options: { env: { type: 'string' }, text: { type: 'boolean' } },
  allowPositionals: true,
});

const config = loadDataEnvOrExit(values.env);
const p = createPersistence(config);
try {
  console.log(`(${describeTarget(config)})`);
  const result = await runRulesCommand(
    command,
    { positionals, text: values.text === true },
    {
      rules: p.rules,
      readFile: (path) => {
        try {
          return readFileSync(path, 'utf8');
        } catch {
          return undefined;
        }
      },
      now: () => new Date(),
    },
  );
  for (const line of result.lines) (result.code === 0 ? console.log : console.error)(line);
  process.exitCode = result.code;
} finally {
  p.client.destroy();
}
