import { describe, expect, it } from 'vitest';
import { checkMigrationsRecorded, describeGuard } from './deploy-guard.js';

const ids = ['0001-a', '0002-b', '0003-c'];

describe('the migration guard', () => {
  it('passes when every migration file is recorded', async () => {
    const result = await checkMigrationsRecorded(ids, () => Promise.resolve(true));
    expect(result).toEqual({ recorded: ids, missing: [] });
    const out = describeGuard(result);
    expect(out.ok).toBe(true);
    expect(out.lines.at(-1)).toBe('All 3 migration(s) are applied on AWS.');
  });

  it('fails naming each missing migration and the procedure', async () => {
    const result = await checkMigrationsRecorded(ids, (id) => Promise.resolve(id !== '0003-c'));
    expect(result.missing).toEqual(['0003-c']);
    const out = describeGuard(result);
    expect(out.ok).toBe(false);
    expect(out.lines).toContain('MISSING  0003-c');
    expect(out.lines.join('\n')).toMatch(/lambdas:stop && pnpm migrate --env \.env\.aws/);
  });

  it('never passes on a lookup error', async () => {
    await expect(checkMigrationsRecorded(ids, () => Promise.reject(new Error('AccessDenied')))).rejects.toThrow();
  });

  it('fails closed when no migration files are found (they are never deleted, so the path is wrong)', async () => {
    const out = describeGuard(await checkMigrationsRecorded([], () => Promise.resolve(true)));
    expect(out.ok).toBe(false);
    expect(out.lines.join('\n')).toMatch(/No migration files found/);
  });
});
