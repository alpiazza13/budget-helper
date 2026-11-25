/**
 * `pnpm meta:unlock <name> [--env <file>]`, e.g. `pnpm meta:unlock sync`
 *
 * Force-releases a lease (`lock#<name>` in Meta) left behind by a crashed run (RUNBOOK). Leases expire on their own
 * (sync: 5 min; publish and sheet locks: 2 min); use this only when you're sure the holder is dead, because two runs
 * could then overlap. The name is lowercased first, so a suggestion ID can be pasted as shown by the API.
 */
import { parseArgs } from 'node:util';
import { LockName, createPersistence } from '@budget-helper/adapters';
import { describeTarget, loadDataEnvOrExit } from './lib/data-env.js';

const { values, positionals } = parseArgs({ options: { env: { type: 'string' } }, allowPositionals: true });
// Lock names are lowercase; a suggestion ID pasted from the API is uppercase (`publish:<id>`).
const name = positionals[0]?.toLowerCase();
if (positionals.length !== 1 || name === undefined || !LockName.safeParse(name).success) {
  console.error('Usage: pnpm meta:unlock <name>   (e.g. sync, migrate, sheet:spending, publish:<suggestion id>)');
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
