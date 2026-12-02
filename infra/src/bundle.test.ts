/**
 * The Lambda bundles (Stage 9a): built with the same esbuild settings as `NodejsFunction`, from the handler entries.
 * Checks that nothing from the e2e API or the test helpers is inside (both are compiled into `apps/api/dist`, which is
 * why the Lambdas are bundled from source), and that each bundle loads in Node and gets as far as reading its config:
 * without `SSM_PREFIX` it must stop with that message, before any AWS call.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { build, type Metafile } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { LAMBDA_BUNDLE } from './app-stack.js';
import { LAMBDA_ENTRIES, REPO_ROOT } from './settings.js';

const out = mkdtempSync(join(tmpdir(), 'bh-bundle-'));
afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

describe.each(Object.entries(LAMBDA_ENTRIES))('the %s Lambda bundle', (name, entry) => {
  const file = join(out, `${name}.mjs`);
  let metafile: Metafile;

  it('builds as one ESM file without the e2e API or test helpers', { timeout: 60_000 }, async () => {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: LAMBDA_BUNDLE.target,
      mainFields: [...LAMBDA_BUNDLE.mainFields],
      banner: { js: LAMBDA_BUNDLE.banner },
      outfile: file,
      metafile: true,
      logLevel: 'silent',
    });
    metafile = result.metafile;
    const inputs = Object.keys(metafile.inputs).map((p) => relative(REPO_ROOT, join(REPO_ROOT, p)));
    expect(inputs.filter((p) => /apps\/api\/src\/e2e\/|test-helpers|\.test\.ts$|msw|vitest/.test(p))).toEqual([]);
    expect(inputs.some((p) => p.includes('apps/api/src/lambda/'))).toBe(true);
  });

  it('loads in Node and stops at config without SSM_PREFIX (no AWS call)', { timeout: 60_000 }, () => {
    const runner = join(out, `${name}-run.mjs`);
    writeFileSync(
      runner,
      `try { await import(${JSON.stringify(file)}); console.log('LOADED'); } catch (e) { console.log(String(e?.message ?? e)); }`,
    );
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', AWS_REGION: 'us-east-1' };
    const res = spawnSync(process.execPath, [runner], { env, encoding: 'utf8', timeout: 30_000 });
    expect(res.stdout.trim()).toBe('SSM_PREFIX must be set in the Lambda');
  });
});
