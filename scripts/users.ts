/**
 * `pnpm users:add <email> --perms read,write[,admin]`, `pnpm users:list`, `pnpm users:remove <email>`
 * (all accept `--env <file>`). Manages the sign-in allowlist (DESIGN §13). See scripts/lib/users-cli.ts.
 */
import { parseArgs } from 'node:util';
import { createPersistence } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';
import { runUsersCommand } from './lib/users-cli.js';

const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  options: { env: { type: 'string' }, perms: { type: 'string' } },
  allowPositionals: true,
});

const config = loadDataEnvOrExit(values.env);
const p = createPersistence(config);
try {
  console.log(`(${describeTarget(config)})`);
  const result = await runUsersCommand(
    command,
    { positionals, perms: values.perms },
    {
      users: p.users,
      now: () => new Date(),
    },
  );
  for (const line of result.lines) (result.code === 0 ? console.log : console.error)(line);
  process.exitCode = result.code;
} finally {
  p.client.destroy();
}
