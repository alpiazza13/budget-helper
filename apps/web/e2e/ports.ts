// The e2e servers' ports: 8788 (API) and 5174 (Vite), plus 10 × slot in a worktree with a `.worktree-slot` file
// (ADR-0033), so `pnpm e2e` in two worktrees never shares (or, locally, reuses) the other's servers. The same formula
// as `slotPorts` in scripts/lib/worktree.ts.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function slot(): number {
  const file = resolve(import.meta.dirname, '..', '..', '..', '.worktree-slot');
  const n = existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0;
  return Number.isInteger(n) && n >= 0 && n <= 9 ? n : 0;
}

export const E2E_API_PORT = 8788 + 10 * slot();
export const E2E_WEB_PORT = 5174 + 10 * slot();
