import type { User } from '@budget-helper/contracts';
import type { UsersRepo } from '@budget-helper/app-services';
import { describe, expect, it } from 'vitest';
import { parsePermissions, runUsersCommand } from './users-cli.js';

function memoryUsers(): UsersRepo & { map: Map<string, User> } {
  const map = new Map<string, User>();
  return {
    map,
    get: (email) => Promise.resolve(map.get(email.toLowerCase())),
    put: (u) => {
      map.set(u.email, u);
      return Promise.resolve();
    },
    recordLogin: () => Promise.reject(new Error('not used by the users CLI')),
    remove: (email) => Promise.resolve(map.delete(email.toLowerCase())),
    list: () => Promise.resolve([...map.values()].sort((a, b) => a.email.localeCompare(b.email))),
  };
}

const now = () => new Date('2026-11-22T10:00:00.000Z');

describe('parsePermissions', () => {
  it('normalizes order, case, spaces and repeats', () => {
    expect(parsePermissions('admin, READ,write,read')).toEqual(['read', 'write', 'admin']);
    expect(parsePermissions('site_name,read,write')).toEqual(['read', 'write', 'site_name']);
  });

  it('rejects missing or unknown permissions', () => {
    expect(parsePermissions(undefined)).toMatch(/required/);
    expect(parsePermissions('read,owner')).toMatch(/unknown permission/);
    expect(parsePermissions('read,')).toMatch(/unknown permission/);
    expect(parsePermissions('read,name')).toMatch(/unknown permission/);
  });
});

describe('users CLI', () => {
  it('adds a user with lowercased email and canonical permissions', async () => {
    const users = memoryUsers();
    const r = await runUsersCommand('add', { positionals: ['You@Example.com'], perms: 'write,read' }, { users, now });
    expect(r).toEqual({ code: 0, lines: ['Added you@example.com (read,write)'] });
    expect(users.map.get('you@example.com')).toEqual({
      email: 'you@example.com',
      permissions: ['read', 'write'],
      createdAt: '2026-11-22T10:00:00.000Z',
      addedBy: 'cli',
    });
  });

  it('updates an existing user, keeping createdAt and lastLoginAt', async () => {
    const users = memoryUsers();
    users.map.set('you@example.com', {
      email: 'you@example.com',
      permissions: ['read'],
      createdAt: '2026-01-01T00:00:00.000Z',
      addedBy: 'cli',
      lastLoginAt: '2026-11-01T00:00:00.000Z',
    });
    const r = await runUsersCommand(
      'add',
      { positionals: ['you@example.com'], perms: 'read,write,admin' },
      { users, now },
    );
    expect(r.lines).toEqual(['Updated you@example.com: read → read,write,admin']);
    expect(users.map.get('you@example.com')?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(users.map.get('you@example.com')?.lastLoginAt).toBe('2026-11-01T00:00:00.000Z');
  });

  it('grants the private site name to an existing user (issue #46)', async () => {
    const users = memoryUsers();
    await runUsersCommand('add', { positionals: ['you@example.com'], perms: 'read,write' }, { users, now });
    const r = await runUsersCommand(
      'add',
      { positionals: ['you@example.com'], perms: 'read,write,site_name' },
      { users, now },
    );
    expect(r.lines).toEqual(['Updated you@example.com: read,write → read,write,site_name']);
    expect(users.map.get('you@example.com')?.permissions).toEqual(['read', 'write', 'site_name']);
  });

  it.each([
    [[], 'read'],
    [['a@example.com', 'b@example.com'], 'read'],
    [['not-an-email'], 'read'],
    [['a@example.com'], undefined],
    [['a@example.com'], 'write'],
    [['a@example.com'], 'admin'],
    [['a@example.com'], 'site_name'],
    [['a@example.com'], 'write,site_name'],
  ])('refuses add %j --perms %s', async (positionals, perms) => {
    const users = memoryUsers();
    const r = await runUsersCommand('add', { positionals, perms }, { users, now });
    expect(r.code).toBe(1);
    expect(users.map.size).toBe(0);
  });

  it('lists and removes', async () => {
    const users = memoryUsers();
    expect((await runUsersCommand('list', { positionals: [] }, { users, now })).lines[0]).toMatch(/No users/);
    await runUsersCommand('add', { positionals: ['b@example.com'], perms: 'read' }, { users, now });
    await runUsersCommand('add', { positionals: ['a@example.com'], perms: 'read,write' }, { users, now });
    const list = await runUsersCommand('list', { positionals: [] }, { users, now });
    expect(list.lines.map((l) => l.split(/\s+/).slice(0, 2))).toEqual([
      ['a@example.com', 'read,write'],
      ['b@example.com', 'read'],
    ]);
    expect((await runUsersCommand('remove', { positionals: ['A@example.com'] }, { users, now })).code).toBe(0);
    expect((await runUsersCommand('remove', { positionals: ['a@example.com'] }, { users, now })).code).toBe(1);
  });

  it('rejects unknown commands', async () => {
    expect((await runUsersCommand('delete', { positionals: [] }, { users: memoryUsers(), now })).code).toBe(1);
    expect((await runUsersCommand(undefined, { positionals: [] }, { users: memoryUsers(), now })).code).toBe(1);
  });
});
