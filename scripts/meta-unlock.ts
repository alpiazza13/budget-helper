/**
 * `pnpm meta:unlock <name> [--env <file>]`, e.g. `pnpm meta:unlock sync`
 *
 * Force-releases a lease (`lock#<name>` in Meta) left behind by a crashed run (RUNBOOK). Leases expire on their own
 * (sync: 5 min); use this only when you're sure the holder is dead, because two runs could then overlap.
 */
import { parseArgs } from 'node:util';
import { LockName, createPersistence } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';

const { values, positionals } = parseArgs({ options: { env: { type: 'string' } }, allowPositionals: true });
const name = positionals[0];
if (positionals.length !== 1 || name === undefined || !LockName.safeParse(name).success) {
  console.error('Usage: pnpm meta:unlock <name>   (e.g. sync, migrate, sheet:spending)');
  process.exit(1);
}

const config = loadDataEnvOrExit(values.env);
const p = createPersistence(config);
try {
  const removed = await p.lock.forceRelease(name);
  console.log(removed ? `Released lock#${name} (${describeTarget(config)}).` : `No lock#${name} was held.`);
} finally {
  p.client.destroy();
}
