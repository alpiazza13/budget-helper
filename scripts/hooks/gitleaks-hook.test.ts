import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPrivateGitleaksConfig, termGroupsFromEnv } from '../lib/gitleaks-rules.js';

// Exercises scripts/hooks/gitleaks.sh in a throwaway git repo with synthetic values.
const here = import.meta.dirname;
const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0;

const PARTNER = 'Zelda Quxwell';
const OTHER_PRIVATE = 'other.private@mailhost.test';

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'bh-hook-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  mkdirSync(join(dir, 'scripts/hooks'), { recursive: true });
  for (const f of ['gitleaks.sh', 'finding.tmpl']) copyFileSync(join(here, f), join(dir, 'scripts/hooks', f));
  const writeRules = () => {
    writeFileSync(
      join(dir, '.gitleaks.private.toml'),
      buildPrivateGitleaksConfig(termGroupsFromEnv({ PARTNER_NAMES: PARTNER, SELF_EMAILS: OTHER_PRIVATE })).toml,
    );
  };
  const stage = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    git('add', name);
  };
  const hook = (...args: string[]) => {
    const r = spawnSync('sh', [resolve(dir, 'scripts/hooks/gitleaks.sh'), ...args], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, writeRules, stage, hook };
}

const past = (path: string) => {
  const t = new Date(Date.now() - 60_000);
  utimesSync(path, t, t);
};

describe.skipIf(!hasGitleaks)('scripts/hooks/gitleaks.sh', () => {
  it('blocks a staged private value and prints only rule, file and line', () => {
    const repo = makeRepo();
    repo.writeRules();
    repo.stage('note.txt', `line one\nwith ${PARTNER} and ${OTHER_PRIVATE} on one line\n`);
    const { code, out } = repo.hook('staged');
    expect(code).not.toBe(0);
    expect(out).toContain('private-partner-name');
    expect(out).toMatch(/note\.txt:2/);
    expect(out).not.toContain('Zelda');
    expect(out).not.toContain('Quxwell');
    expect(out).not.toContain(OTHER_PRIVATE);
    expect(out).not.toContain('on one line');
  });

  it('passes clean staged changes', () => {
    const repo = makeRepo();
    repo.writeRules();
    repo.stage('note.txt', 'nothing private, says partner\n');
    expect(repo.hook('staged').code).toBe(0);
  });

  it('blocks a private value in the commit message', () => {
    const repo = makeRepo();
    repo.writeRules();
    const msg = join(repo.dir, 'MSG');
    writeFileSync(msg, `fix: thing for ${PARTNER}\n`);
    const { code, out } = repo.hook('message', msg);
    expect(code).not.toBe(0);
    expect(out).toContain('the commit message');
    expect(out).not.toContain('Zelda');
  });

  it.each(['.env', '.env.prod-local'])('fails closed when %s exists but private rules are missing', (envFile) => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, envFile), 'PARTNER_NAMES=x\n');
    repo.stage('note.txt', 'clean\n');
    const { code, out } = repo.hook('staged');
    expect(code).toBe(1);
    expect(out).toContain('pnpm secrets:gitleaks');
  });

  it('fails closed when an env file is newer than the private rules', () => {
    const repo = makeRepo();
    repo.writeRules();
    past(join(repo.dir, '.gitleaks.private.toml'));
    writeFileSync(join(repo.dir, '.env.prod-local'), 'PARTNER_NAMES=x\n');
    repo.stage('note.txt', 'clean\n');
    expect(repo.hook('staged').code).toBe(1);
  });

  it('ignores .env.example and warns when there is no local env and no private rules', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, '.env.example'), 'PARTNER_NAMES=\n');
    repo.stage('note.txt', 'clean\n');
    const { code, out } = repo.hook('staged');
    expect(code).toBe(0);
    expect(out).toContain('default rules only');
  });
});
