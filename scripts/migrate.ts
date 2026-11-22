/**
 * `pnpm migrate [--dry-run] [--env <file>]`
 *
 * Runs the data migrations in scripts/migrations/ that aren't recorded in Meta yet (ADR-0015, scripts/lib/migrations.ts).
 * `--dry-run` lists what would run.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createPersistence, systemClock } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';
import { REPO_ROOT } from './lib/env-file.js';
import { discoverMigrations, loadMigration, runMigrations } from './lib/migrations.js';

const { values } = parseArgs({
  options: { env: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
});
const config = loadDataEnvOrExit(values.env);
const p = createPersistence(config);
const dryRun = values['dry-run'];

try {
  console.log(`Migrating ${describeTarget(config)}${dryRun ? ' (dry run)' : ''}`);
  const files = await discoverMigrations(join(REPO_ROOT, 'scripts', 'migrations'));
  const result = await runMigrations({
    files,
    load: loadMigration,
    meta: p.meta,
    lock: p.lock,
    clock: systemClock,
    context: { ctx: p.ctx, repos: p },
    log: (m) => {
      console.log(m);
    },
    dryRun,
  });
  for (const id of result.unknownRecorded) console.warn(`! ${id} is recorded as applied but has no file here`);
  if (dryRun) {
    console.log(result.pending.length ? `Pending: ${result.pending.join(', ')}` : 'Nothing pending.');
  } else {
    console.log(result.applied.length ? `Applied ${String(result.applied.length)} migration(s).` : 'Nothing to do.');
  }
} catch (e) {
  console.error(`Migration failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  p.client.destroy();
}
