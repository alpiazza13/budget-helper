/**
 * The testable parts of `pnpm sync` and `pnpm sync:init`: argument checks, the starting cursor, the run summary and
 * error messages. Everything printed is IDs, counts, dates and error codes, never email content (CLAUDE.md rule 8).
 */
import {
  GoogleApiError,
  SYNC_LOCK,
  SYNC_LOCK_TTL_MS,
  SyncFloodError,
  SyncLockLostError,
  WrongMailboxError,
  type LockPort,
  type MailPort,
  type MetaRepo,
  type SyncSummary,
} from '@budget-helper/app-services';
import { LocalDate, aiFailureCause, type SyncCursor } from '@budget-helper/contracts';
import { localDateOf, startOfLocalDay } from '@budget-helper/domain';

export interface CliResult {
  code: number;
  lines: string[];
}

export type InitMode = { mode: 'from-now' } | { mode: 'since'; date: LocalDate };

/** `--from-now` or `--since YYYY-MM-DD` (exactly one). */
export function parseInitArgs(values: { 'from-now'?: boolean; since?: string }): InitMode | string {
  const fromNow = values['from-now'] === true;
  if (fromNow === (values.since !== undefined))
    return 'Usage: pnpm sync:init --from-now | --since YYYY-MM-DD [--force]';
  if (fromNow) return { mode: 'from-now' };
  const date = LocalDate.safeParse(values.since);
  if (!date.success) return '--since must be a date like 2026-11-01';
  return { mode: 'since', date: date.data };
}

function describeCursor(c: SyncCursor): string {
  const parts = [
    c.historyId === undefined ? 'no history cursor' : 'a history cursor',
    c.startFrom === undefined ? undefined : `start ${c.startFrom}`,
    c.lastSuccessAt === undefined ? 'never succeeded' : `last success ${c.lastSuccessAt}`,
  ];
  return parts.filter((p) => p !== undefined).join(', ');
}

/**
 * Set the starting cursor. `--from-now`: the inbox's current history ID (existing mail is never suggested; used at
 * cut-over, Stage 8). `--since D`: mail received from midnight of D in New York (Trash excluded), for a first run
 * over mail that is already in the inbox. Refuses to replace an existing cursor without `--force`, and refuses while
 * a sync is running.
 */
export async function runSyncInit(
  mode: InitMode,
  force: boolean,
  deps: { meta: MetaRepo; lock: LockPort; mail: Pick<MailPort, 'currentHistoryId'>; now: () => Date },
): Promise<CliResult> {
  if (mode.mode === 'since' && mode.date > localDateOf(deps.now())) {
    return { code: 1, lines: ['--since must not be in the future (New York date).'] };
  }
  // Lock first, then check: a sync that finishes between the check and the write could otherwise have its new
  // cursor replaced without --force.
  const lease = await deps.lock.acquire(SYNC_LOCK, SYNC_LOCK_TTL_MS);
  if (!lease) return { code: 1, lines: ['A sync is running (lock#sync is held). Try again when it has finished.'] };
  try {
    const existing = await deps.meta.getSyncCursor();
    if (existing && !force) {
      return {
        code: 1,
        lines: [
          `A sync cursor already exists (${describeCursor(existing)}).`,
          'Re-run with --force to replace it. Mail between the old and the new starting point would then be skipped or re-listed.',
        ],
      };
    }
    const cursor: SyncCursor =
      mode.mode === 'from-now'
        ? { historyId: await deps.mail.currentHistoryId(), startFrom: deps.now().toISOString() }
        : { startFrom: startOfLocalDay(mode.date).toISOString() };
    await deps.meta.putSyncCursor(cursor);
    return {
      code: 0,
      lines: [
        mode.mode === 'from-now'
          ? 'Sync cursor set to now: only mail arriving from now on will be processed.'
          : `Sync cursor set to ${mode.date} (New York): the next \`pnpm sync\` processes mail received since then, Trash excluded.`,
      ],
    };
  } finally {
    await deps.lock.release(lease);
  }
}

/** The run summary, one fact per line. */
export function formatSummary(s: SyncSummary): string[] {
  if (s.outcome === 'locked') return ['Another sync is running (lock#sync is held); nothing done.'];
  if (s.outcome === 'not_initialized') {
    return ['No sync cursor yet. Run `pnpm sync:init --from-now` or `pnpm sync:init --since YYYY-MM-DD` first.'];
  }
  const lines = [
    `Listed ${s.listed} message(s)${s.usedFallback ? ' (history expired: fell back to listing all mail since the last success)' : ''}.`,
    `  stored ${s.stored}: ${s.suggested} suggested, ${s.ignored} ignored, ${s.unparsed} unparsed`,
    `  suggestions created ${s.suggestionsCreated}${s.fallbackSuggestions > 0 ? ` (${s.fallbackSuggestions} from the AI fallback, flagged for review)` : ''}, Venmo copies linked ${s.linked}`,
    `  already stored ${s.alreadyStored}, skipped ${s.skipped} (deleted, spam/trash/draft, or sent by the inbox)`,
  ];
  if (s.securitySkipped > 0) {
    lines.push(`  ${s.securitySkipped} account-security email(s) kept from the AI (they wait in Needs attention)`);
  }
  if (s.aiCallsSkipped > 0) {
    const which = s.aiLimit === 'day' ? 'daily' : 'per-run';
    lines.push(
      `  ${which} AI call limit reached after ${s.aiCalls} call(s) this run: ${s.aiCallsSkipped} email(s) got ` +
        'placeholders or wait in Needs attention (RUNBOOK: AI call limit)',
    );
  }
  if (s.aiFailures > 0) {
    lines.push(
      `  ${s.aiFailures} AI call(s) failed: placeholders used, or the email left in Needs attention (RUNBOOK: AI call(s) failed)`,
      `    ${aiFailureCause(s.aiFailureCode)} [${s.aiFailureCode ?? 'unknown'}]`,
    );
  }
  if (s.resolved > 0) lines.push(`  resolved ${s.resolved} linked copy(ies) in Gmail`);
  if (s.wouldResolve > 0) lines.push(`  would resolve ${s.wouldResolve} (GMAIL_RESOLVE_ACTION=none)`);
  if (s.processingErrors > 0) lines.push(`  ${s.processingErrors} stored as unparsed after a processing error`);
  if (s.gaveUp.length > 0) {
    lines.push(`  gave up on ${s.gaveUp.join(', ')} after repeated failures (RUNBOOK: "sync gave up on a message")`);
  }
  if (s.unreadable > 0) {
    lines.push(`  ${s.unreadable} given-up message(s) listed under Needs attention → Couldn't be read`);
  }
  if (s.duplicateCheckSkipped.length > 0) {
    lines.push(
      `  couldn't read the sheet for: ${s.duplicateCheckSkipped.join(', ')} ` +
        '(no sheet duplicate check and no AI examples from it this run)',
    );
  }
  lines.push(
    s.cursorAdvanced
      ? 'Cursor advanced.'
      : `Cursor NOT advanced: ${s.notStored} message(s) couldn't be stored and will be retried next run.`,
  );
  return lines;
}

/** A value-free explanation of a run-stopping error, with what to do. */
export function explainSyncError(e: unknown): string {
  if (e instanceof WrongMailboxError) return `${e.message} (RUNBOOK: WrongMailboxError).`;
  if (e instanceof GoogleApiError && e.reason === 'invalid_grant') {
    return `${e.message}: the Gmail refresh token was revoked or expired. Run \`pnpm gmail:authorize\` (RUNBOOK: invalid_grant).`;
  }
  if (e instanceof SyncLockLostError) return `${e.message}. Nothing past the last stored message was lost; re-run.`;
  if (e instanceof SyncFloodError) {
    return (
      `Flood breaker: ${e.message}. Look at the inbox. If it's flooded: select the flood and delete it (Trash), add a ` +
      'Gmail filter that deletes new ones, then run `pnpm sync --allow-flood` once (trashed mail is skipped: no AI, no ' +
      'storage). If the mail is real (e.g. a first `sync:init --since` over months), just run ' +
      '`pnpm sync --allow-flood` once; the AI limits still apply, and later runs finish the backlog if that one ' +
      "can't (RUNBOOK: flood breaker)."
    );
  }
  if (e instanceof GoogleApiError) return `${e.message} (RUNBOOK lists Google errors).`;
  return `sync failed: ${e instanceof Error ? e.name : 'unknown error'}`;
}
