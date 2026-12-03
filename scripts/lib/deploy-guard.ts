/**
 * The deploy job's migration guard (Stage 9b, owner decision): before code is deployed to AWS, every data migration in
 * `scripts/migrations/` must already be recorded as applied there (`migration#<id>` in Meta). New code that expects a
 * new item shape must never start against unmigrated data (ADR-0015; DEPLOY "A deploy that bumps a schema version").
 *
 * Pure: the lookup is a port, so tests need no AWS. The CLI (`pnpm deploy:check-migrations`) reads with GetItem on the
 * key attribute only, the one data access the deploy role has (`infra/src/deploy-stack.ts`).
 */

export interface GuardResult {
  recorded: string[];
  missing: string[];
}

/** Checks each migration id, in order. A lookup failure throws: the guard never passes on an error. */
export async function checkMigrationsRecorded(
  ids: readonly string[],
  isRecorded: (id: string) => Promise<boolean>,
): Promise<GuardResult> {
  const result: GuardResult = { recorded: [], missing: [] };
  for (const id of ids) {
    ((await isRecorded(id)) ? result.recorded : result.missing).push(id);
  }
  return result;
}

/** What the deploy job prints: migration ids only (they're file names in git, nothing private). */
export function describeGuard(result: GuardResult): { ok: boolean; lines: string[] } {
  const lines = [...result.recorded.map((id) => `applied  ${id}`), ...result.missing.map((id) => `MISSING  ${id}`)];
  // Migrations are never deleted (scripts/migrations/README.md), so none found means a wrong path: fail closed.
  if (result.recorded.length === 0 && result.missing.length === 0) {
    lines.push('No migration files found in scripts/migrations/: not deploying (wrong checkout or path?).');
    return { ok: false, lines };
  }
  if (result.missing.length === 0) {
    lines.push(`All ${String(result.recorded.length)} migration(s) are applied on AWS.`);
    return { ok: true, lines };
  }
  lines.push(
    'Not deployed: migrations not yet applied on AWS. Follow DEPLOY "A deploy that bumps a schema version":',
    '  pnpm lambdas:stop && pnpm migrate --env .env.aws, then run this workflow again, then pnpm lambdas:start.',
  );
  return { ok: false, lines };
}
