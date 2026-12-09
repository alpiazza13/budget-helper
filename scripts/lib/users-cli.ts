/**
 * Logic for `pnpm users:add|list|remove` (scripts/users.ts), separated from process I/O so it can be unit-tested
 * with an in-memory repo. Returns the lines to print and an exit code.
 */
import { Permission, UserEmail, type User } from '@budget-helper/contracts';
import type { UsersRepo } from '@budget-helper/app-services';

export interface CliResult {
  code: 0 | 1;
  lines: string[];
}

const USAGE = [
  'Usage:',
  '  pnpm users:add <email> --perms read,write[,admin][,site_name]   (site_name: sees the private site name)',
  '  pnpm users:list',
  '  pnpm users:remove <email>',
  'All accept --env <file> (default .env).',
];

/** `read,write` → `['read', 'write']`, in canonical order. Errors name the bad token only when it is a known shape. */
export function parsePermissions(text: string | undefined): Permission[] | string {
  if (text === undefined || text.trim() === '') return '--perms is required, e.g. --perms read,write';
  const tokens = text.split(',').map((t) => t.trim().toLowerCase());
  const perms = new Set<Permission>();
  for (const t of tokens) {
    const p = Permission.safeParse(t);
    if (!p.success) return `unknown permission (expected ${Permission.options.join(', ')})`;
    perms.add(p.data);
  }
  return Permission.options.filter((p) => perms.has(p));
}

function parseEmail(text: string | undefined): string | undefined {
  const r = UserEmail.safeParse(text);
  return r.success ? r.data : undefined;
}

export async function runUsersCommand(
  command: string | undefined,
  args: { positionals: string[]; perms?: string | undefined },
  deps: { users: UsersRepo; now: () => Date },
): Promise<CliResult> {
  const fail = (msg: string): CliResult => ({ code: 1, lines: [msg, ...USAGE] });

  switch (command) {
    case 'add': {
      if (args.positionals.length !== 1) return fail('users:add takes exactly one email.');
      const email = parseEmail(args.positionals[0]);
      if (!email) return fail('Not a valid email address.');
      const perms = parsePermissions(args.perms);
      if (typeof perms === 'string') return fail(perms);
      if (perms.includes('admin') && !perms.includes('read')) {
        return fail('admin without read makes no sense; use --perms read,write,admin.');
      }
      if (perms.includes('write') && !perms.includes('read')) {
        return fail('write without read makes no sense; use --perms read,write.');
      }
      if (perms.includes('site_name') && !perms.includes('read')) {
        return fail('site_name without read makes no sense; use --perms read,write,site_name.');
      }
      const existing = await deps.users.get(email);
      const user: User = existing
        ? { ...existing, permissions: perms }
        : { email, permissions: perms, createdAt: deps.now().toISOString(), addedBy: 'cli' };
      await deps.users.put(user);
      return {
        code: 0,
        lines: [
          existing
            ? `Updated ${email}: ${existing.permissions.join(',')} → ${perms.join(',')}`
            : `Added ${email} (${perms.join(',')})`,
        ],
      };
    }
    case 'list': {
      if (args.positionals.length !== 0) return fail('users:list takes no arguments.');
      const users = await deps.users.list();
      if (users.length === 0) return { code: 0, lines: ['No users. Add one with `pnpm users:add`.'] };
      const width = Math.max(...users.map((u) => u.email.length));
      // Wide enough for every permission at once, so the last-login column lines up.
      const permsWidth = Permission.options.join(',').length;
      return {
        code: 0,
        lines: users.map(
          (u) =>
            `${u.email.padEnd(width)}  ${u.permissions.join(',').padEnd(permsWidth)}  last login ${u.lastLoginAt ?? 'never'}`,
        ),
      };
    }
    case 'remove': {
      if (args.positionals.length !== 1) return fail('users:remove takes exactly one email.');
      const email = parseEmail(args.positionals[0]);
      if (!email) return fail('Not a valid email address.');
      const removed = await deps.users.remove(email);
      return removed
        ? { code: 0, lines: [`Removed ${email}. Their next request is refused.`] }
        : { code: 1, lines: [`${email} is not in the allowlist.`] };
    }
    default:
      return fail('Unknown command.');
  }
}
