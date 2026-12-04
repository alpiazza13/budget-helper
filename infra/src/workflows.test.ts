/**
 * The GitHub Actions workflows against the deploy setup (Stage 9b, ADR-0030). The AWS role trusts every workflow run
 * on main, so only `deploy.yml` may ask GitHub for an identity token, and it may deploy only the pipeline stacks.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PIPELINE_STACKS, REPO_ROOT, STACK_NAMES } from './settings.js';

const dir = join(REPO_ROOT, '.github', 'workflows');
const workflows = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
);
const deploy = workflows['deploy.yml'] ?? '';

describe('workflows', () => {
  it('only deploy.yml requests an OIDC token (the role trusts any workflow on main)', () => {
    for (const [name, text] of Object.entries(workflows)) {
      if (name === 'deploy.yml') expect(text).toMatch(/^\s+id-token: write/m);
      else expect(text, name).not.toMatch(/id-token:\s*write/);
    }
  });

  it('deploy.yml runs only by hand, from main, one at a time and never cancelled', () => {
    expect(deploy).toMatch(/^on:\n {2}workflow_dispatch:/m);
    expect(deploy).not.toMatch(/^\s+(push|pull_request|pull_request_target|workflow_run|schedule):/m);
    expect(deploy).toContain('if [ "${GITHUB_REF}" != "refs/heads/main" ]; then');
    expect(deploy).toMatch(/group: deploy-prod\n\s+cancel-in-progress: false/);
  });

  it('deploy.yml deploys exactly the pipeline stacks, never the Deploy stack, after the migration guard', () => {
    const stacks = /^ {2}STACKS: (.+)$/m.exec(deploy)?.[1]?.split(' ');
    expect(stacks).toEqual([...PIPELINE_STACKS]);
    expect(deploy).not.toContain(STACK_NAMES.deploy);
    expect(deploy).not.toMatch(/cdk (deploy|diff) .*--all/);
    expect(deploy.indexOf('pnpm deploy:check-migrations')).toBeGreaterThan(-1);
    expect(deploy.indexOf('pnpm deploy:check-migrations')).toBeLessThan(deploy.indexOf('pnpm cdk deploy'));
  });

  it('pins every third-party action to a full commit SHA', () => {
    for (const [name, text] of Object.entries(workflows)) {
      for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
        expect(m[1], name).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      }
    }
  });
});
