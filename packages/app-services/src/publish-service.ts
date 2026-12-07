/**
 * PublishService (ARCHITECTURE §6.3, DESIGN §10): approve or retry a suggestion and write its operations to the sheet.
 *
 * Runs inside the approve/retry request (owner decision D3, ADR-0020):
 * 1. Take `lock#publish:<id>` and `lock#sheet:<tab>` for every tab touched (in tab order, so two publishes can't each
 *    hold one the other needs). A held lock refuses with `sheet_busy` and changes nothing.
 * 2. Versioned update to `publishing` (with the edited operations, on approve), plus an Interaction.
 * 3. Header check per tab, then the operations in order, skipping those already `done`:
 *    - append: persist `writing` with the intended row, then write. An append found in `writing` (a crash or a lost
 *      response) first looks for its own content in the intended row and the tab's last 20 rows: no double append.
 *    - adjust (safe adjust): re-read the row; as snapshotted → persist `writing`, write the new price; already showing
 *      the adjusted price → done (no second subtraction); otherwise exactly one matching row elsewhere, or `row_moved`.
 * 4. All done → `published`, then merchant memory and trashing (both best effort). Any failure → `publish_failed`
 *    with a value-free code in `publishError`.
 *
 * A crash leaves the suggestion `publishing` with its lock held until it expires (2 minutes); `retry` then resumes it.
 * Every per-operation state change is persisted before the Sheets call it guards.
 */
import {
  isSpendingAppend,
  Operation,
  type AdjustOperation,
  type AppendOperation,
  type Interaction,
  type OpStatus,
  type PublishErrorCode,
  type RowRef,
  type SheetSpendingRow,
  type SpendingTabKey,
  type Suggestion,
  type TabKey,
  type User,
} from '@budget-helper/contracts';
import {
  centsToSheetNumber,
  checkAdjust,
  headersMatch,
  normalizeMerchant,
  publishProblems,
  rowMatchesAppend,
  withStoredRowRefs,
  type AdjustCheck,
} from '@budget-helper/domain';
import { resolveSourceEmails } from './email-resolve.js';
import {
  GoogleApiError,
  RowNotEmptyError,
  SchemaMismatchError,
  type MailPort,
  type SheetPort,
} from './ports/google.js';
import type { Logger } from './ports/logger.js';
import {
  NotFoundError,
  VersionConflictError,
  type Clock,
  type EmailsRepo,
  type InteractionsRepo,
  type Lease,
  type LockPort,
  type MemoryRepo,
  type SuggestionsRepo,
} from './ports/persistence.js';
import { ServiceError, notFound, versionConflict } from './service-error.js';
import { describeError } from './sync-service.js';

export const PUBLISH_LOCK_TTL_MS = 2 * 60_000;
/** Rows read per request when an adjust scans the whole tab for its moved row. */
const SCAN_CHUNK = 2000;

/**
 * Lock names are lowercase (`DynamoLeaseLock` refuses anything else); suggestion IDs are uppercase ULIDs, which are
 * case-insensitive, so the lowercased ID still names exactly one suggestion.
 */
export const publishLockName = (id: string) => `publish:${id.toLowerCase()}`;
export const sheetLockName = (tab: TabKey) => `sheet:${tab}`;

export interface PublishDeps {
  suggestions: SuggestionsRepo;
  emails: EmailsRepo;
  interactions: InteractionsRepo;
  memory: Pick<MemoryRepo, 'put'>;
  /** One adapter per request: its header check is cached for its lifetime (DESIGN §10). */
  sheets: SheetPort;
  mail: Pick<MailPort, 'resolve'>;
  lock: LockPort;
  clock: Clock;
  logger: Logger;
  newId: () => string;
}

/** Publishing stopped: becomes `publishError` (and the failed op's `error`). */
class PublishStop extends Error {
  override readonly name = 'PublishStop';
  constructor(
    readonly code: PublishErrorCode,
    readonly detail?: string,
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`);
  }
}

type Locks = Lease[];

/** The suggestion being published, as last stored, and the leases this publish holds. */
interface Run {
  s: Suggestion;
  locks: Locks;
}

export class PublishService {
  constructor(private readonly deps: PublishDeps) {}

  /**
   * Approve a pending suggestion (optionally with edited operations) and publish it. Returns the suggestion as it
   * ends: `published` or `publish_failed`.
   * @throws ServiceError not_found, version_conflict, invalid_state, validation_failed, sheet_busy
   */
  async approve(id: string, version: number, user: User, edited?: readonly Operation[]): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'pending') throw invalidState(s.status, 'approved');
    // An adjust's row comes only from pick-row (the sheet), never from the edit (owner decision D2).
    const operations =
      edited === undefined
        ? s.operations
        : withStoredRowRefs(
            s.operations,
            edited.map((op) => Operation.parse(op)),
          );
    assertPublishable(operations, { approve: true });
    const locks = await this.takeLocks(s.id, operations);
    try {
      // Under the tab locks, so no other publish can reach `writing` on the same row between check and write.
      await this.assertNoAdjustInFlight(s.id, operations);
      const next: Suggestion = withoutError({
        ...s,
        status: 'publishing',
        operations,
        opStatus: operations.map((_, index) => ({ index, state: 'todo' as const })),
        updatedAt: this.now(),
      });
      const stored = await this.update(next, s.version);
      await this.audit('approve', s, stored, user);
      return await this.publish(stored, locks);
    } finally {
      await this.release(locks);
    }
  }

  /**
   * Resume a `publish_failed` suggestion, or a `publishing` one whose publish crashed (its lock has expired).
   * @throws ServiceError not_found, version_conflict, invalid_state, validation_failed, sheet_busy
   */
  async retry(id: string, version: number, user: User): Promise<Suggestion> {
    const s = await this.load(id, version);
    if (s.status !== 'publish_failed' && s.status !== 'publishing') throw invalidState(s.status, 'retried');
    assertPublishable(s.operations);
    // For `publishing`, getting the lock is what proves the earlier publish is no longer running.
    const locks = await this.takeLocks(s.id, s.operations);
    try {
      await this.assertNoAdjustInFlight(s.id, s.operations);
      const next: Suggestion = withoutError({
        ...s,
        status: 'publishing',
        opStatus: s.operations.map((_, index) => {
          const st = s.opStatus.find((o) => o.index === index);
          // A failed op starts over; `writing` stays, so the op first looks for what it may already have written.
          if (st === undefined || st.state === 'failed') return { index, state: 'todo' as const };
          // The previous attempt's error goes; the row it was writing to stays.
          return { index, state: st.state, ...(st.rowNumber === undefined ? {} : { rowNumber: st.rowNumber }) };
        }),
        updatedAt: this.now(),
      });
      const stored = await this.update(next, s.version);
      await this.audit('retry', s, stored, user);
      return await this.publish(stored, locks);
    } finally {
      await this.release(locks);
    }
  }

  // ---------- publishing ----------

  private async publish(start: Suggestion, locks: Locks): Promise<Suggestion> {
    // `run.s` is always the latest stored version: every op step updates it, so a failure is recorded on top of it.
    const run: Run = { s: start, locks };
    let current: number | undefined;
    try {
      await this.checkHeaders(start.operations);
      for (const [index, op] of start.operations.entries()) {
        if (stateOf(run.s, index).state === 'done') continue;
        current = index;
        await this.keepLocks(locks);
        if (op.type === 'append') await this.append(run, index, op);
        else await this.adjust(run, index, op);
      }
      current = undefined;
      const now = this.now();
      await this.persist(run, (s) => withoutError({ ...s, status: 'published', publishedAt: now, updatedAt: now }));
      this.deps.logger.info('publish.done', { suggestionId: run.s.id, ops: run.s.operations.length });
    } catch (e) {
      return this.recordFailure(run.s, current, toStop(e));
    }
    await this.remember(run.s);
    await resolveSourceEmails(this.deps, run.s);
    return run.s;
  }

  /**
   * `publish_failed` with the code. The op that failed keeps `writing` if it had reached it (the write may have
   * landed with its response lost), so a retry first looks for what it wrote; an op that never got that far is
   * `failed` and starts over on retry.
   */
  private async recordFailure(s: Suggestion, opIndex: number | undefined, stop: PublishStop): Promise<Suggestion> {
    const { logger, suggestions } = this.deps;
    logger.warn('publish.failed', { suggestionId: s.id, code: stop.code, opIndex });
    if (stop.code === 'lease_lost') return s; // another retry may own it now: write nothing more
    let opStatus = s.opStatus;
    if (opIndex !== undefined) {
      const st = stateOf(s, opIndex);
      opStatus = setState(opStatus, opIndex, {
        ...(st.rowNumber === undefined ? {} : { rowNumber: st.rowNumber }),
        state: st.state === 'writing' ? 'writing' : 'failed',
        error: stop.code,
      });
    }
    const next: Suggestion = {
      ...s,
      status: 'publish_failed',
      publishError: stop.message.slice(0, 500),
      opStatus,
      updatedAt: this.now(),
    };
    try {
      return await suggestions.update(next, s.version);
    } catch (e) {
      // Left `publishing`: `retry` resumes it once the lock expires.
      logger.error('publish.failure_not_recorded', { suggestionId: s.id, error: describeError(e) });
      return s;
    }
  }

  private async checkHeaders(operations: readonly Operation[]): Promise<void> {
    for (const tab of tabsOf(operations)) {
      const { sheets } = this.deps;
      if (!headersMatch(tab, await sheets.readHeader(tab), sheets.mfaOwesHeaders)) throw new SchemaMismatchError(tab);
    }
  }

  private async append(run: Run, index: number, op: AppendOperation): Promise<void> {
    const { sheets } = this.deps;
    const st = stateOf(run.s, index);
    if (st.state === 'writing' && st.rowNumber !== undefined && (await this.holdsAppend(op, st.rowNumber))) {
      await this.setOp(run, index, { state: 'done', rowNumber: st.rowNumber });
      return;
    }
    const rowNumber = await sheets.findNextEmptyRow(op.tabKey);
    await this.setOp(run, index, { state: 'writing', rowNumber });
    await sheets.writeRow(op.tabKey, rowNumber, op.row);
    await this.setOp(run, index, { state: 'done', rowNumber });
  }

  /**
   * Whether the row this append was writing to holds exactly its content: then the write landed and only its
   * response was lost. Only that row counts. An identical row elsewhere is far more likely another purchase (two
   * subway rides on one day) than this write moved by hand, so it is never taken as ours: that would silently drop a
   * row. The cost of this choice: if rows above were deleted after the write landed, the retry appends a duplicate.
   */
  private async holdsAppend(op: AppendOperation, rowNumber: number): Promise<boolean> {
    const [read] = await this.deps.sheets.readRows(op.tabKey, { fromRow: rowNumber, toRow: rowNumber });
    return read?.rowNumber === rowNumber && read.result.ok && rowMatchesAppend(op, read.result.row);
  }

  private async adjust(run: Run, index: number, op: AdjustOperation): Promise<void> {
    const { sheets } = this.deps;
    const ref = op.rowRef;
    if (ref === undefined) throw new PublishStop('internal', 'adjust without a row'); // assertPublishable checked
    const target = { ...op, rowRef: ref };
    const st = stateOf(run.s, index);
    // After a crash the op may have moved on to another row than the snapshot's (see below).
    const first = st.state === 'writing' && st.rowNumber !== undefined ? st.rowNumber : ref.rowNumber;
    const at = await this.readSpendingRow(op.tabKey, first);
    let rowNumber = first;
    let check = at === undefined ? ({ state: 'different' } as const) : checkAdjust(target, at);
    if (check.state === 'applied' && st.state !== 'writing') {
      // Showing the adjusted price before this publish wrote anything: someone else changed the row.
      check = { state: 'different' };
    }
    if (check.state === 'different') {
      const moved = await this.findMovedRow(op.tabKey, target, st.state === 'writing');
      rowNumber = moved.rowNumber;
      check = moved.check;
    }
    if (check.state === 'expected') {
      await this.setOp(run, index, { state: 'writing', rowNumber });
      await sheets.writeCell(op.tabKey, rowNumber, 'E', centsToSheetNumber(check.newPriceCents));
    }
    await this.setOp(run, index, { state: 'done', rowNumber });
  }

  private async readSpendingRow(tab: SpendingTabKey, rowNumber: number): Promise<SheetSpendingRow | undefined> {
    const [read] = await this.deps.sheets.readRows(tab, { fromRow: rowNumber, toRow: rowNumber });
    return read?.rowNumber === rowNumber && read.result.ok ? read.result.row : undefined;
  }

  /**
   * Rows may have moved (sorted, inserted above): the one row still matching the snapshot, or `row_moved`. After an
   * attempt that reached `writing`, a row already showing the adjusted price counts too (the write landed, then the
   * row moved), so a re-pick can't snapshot the reduced price and subtract again. More than one match → `row_moved`.
   */
  private async findMovedRow(
    tab: SpendingTabKey,
    op: AdjustOperation & { rowRef: RowRef },
    wasWriting: boolean,
  ): Promise<{ rowNumber: number; check: AdjustCheck }> {
    const { sheets } = this.deps;
    const last = (await sheets.findNextEmptyRow(tab)) - 1;
    const matches: { rowNumber: number; check: AdjustCheck }[] = [];
    for (let from = 2; from <= last; from += SCAN_CHUNK) {
      const rows = await sheets.readRows(tab, { fromRow: from, toRow: Math.min(last, from + SCAN_CHUNK - 1) });
      for (const r of rows) {
        if (!r.result.ok) continue;
        const check = checkAdjust(op, r.result.row);
        if (check.state === 'expected' || (wasWriting && check.state === 'applied')) {
          matches.push({ rowNumber: r.rowNumber, check });
        }
      }
    }
    const [only] = matches;
    if (only === undefined || matches.length > 1) throw new PublishStop('row_moved');
    return only;
  }

  /**
   * Card purchases: final rows under `merchant#<normalized>`, which the AI context reads (DESIGN §12). Calcio logs:
   * the final row under `calcio-team#<team>`, so the team's next log gets the venue the user approved (DESIGN §9).
   */
  private async remember(s: Suggestion): Promise<void> {
    if (s.kind === 'calcio' && s.calcioTeam !== undefined) {
      for (const op of s.operations) {
        if (op.type !== 'append' || op.tabKey !== 'calcio') continue;
        try {
          await this.deps.memory.put({
            key: `calcio-team#${s.calcioTeam}`,
            at: this.now(),
            suggestionId: s.id,
            tabKey: 'calcio',
            row: op.row,
          });
        } catch (e) {
          this.deps.logger.warn('publish.memory_failed', { suggestionId: s.id, error: describeError(e) });
        }
      }
      return;
    }
    const event = s.parsedEvent;
    if (s.kind !== 'purchase' || event?.type !== 'card_purchase') return;
    const normalized = normalizeMerchant(event.merchantRaw);
    if (normalized === '') return;
    for (const op of s.operations) {
      // Merchant memory feeds the spending prompts only; an MFA row added to the purchase isn't remembered.
      if (!isSpendingAppend(op)) continue;
      try {
        await this.deps.memory.put({
          key: `merchant#${normalized}`,
          at: this.now(),
          suggestionId: s.id,
          tabKey: op.tabKey,
          row: op.row,
        });
      } catch (e) {
        this.deps.logger.warn('publish.memory_failed', { suggestionId: s.id, error: describeError(e) });
      }
    }
  }

  // ---------- helpers ----------

  private now(): string {
    return this.deps.clock.now().toISOString();
  }

  private async load(id: string, version: number): Promise<Suggestion> {
    const s = await this.deps.suggestions.get(id);
    if (s === undefined) throw notFound('suggestion');
    if (s.version !== version) throw versionConflict();
    return s;
  }

  private async update(next: Suggestion, expectedVersion: number): Promise<Suggestion> {
    try {
      return await this.deps.suggestions.update(next, expectedVersion);
    } catch (e) {
      if (e instanceof VersionConflictError) throw versionConflict();
      if (e instanceof NotFoundError) throw notFound('suggestion');
      throw e;
    }
  }

  /** Persist one op's state before the Sheets call it guards (or after the one it records). */
  private async setOp(run: Run, index: number, st: Omit<OpStatus, 'index'>): Promise<void> {
    await this.persist(run, (s) => ({ ...s, opStatus: setState(s.opStatus, index, st), updatedAt: this.now() }));
  }

  /**
   * Store `change(run.s)`. If the suggestion changed meanwhile without touching the publish (sync linking a second
   * Venmo copy adds a source message), re-apply the change on the fresh copy once. Anything else that changed it
   * (another retry took over after our lease expired) is a conflict: the publish stops (`lease_lost`).
   */
  private async persist(run: Run, change: (s: Suggestion) => Suggestion): Promise<void> {
    try {
      run.s = await this.update(change(run.s), run.s.version);
      return;
    } catch (e) {
      if (!(e instanceof ServiceError && e.code === 'version_conflict')) throw e;
    }
    const fresh = await this.deps.suggestions.get(run.s.id);
    const untouched =
      fresh !== undefined &&
      fresh.status === run.s.status &&
      sameJson(fresh.opStatus, run.s.opStatus) &&
      sameJson(fresh.operations, run.s.operations);
    if (!untouched) throw versionConflict();
    // Still ours? A retry that took over after our lease expired can leave those fields unchanged mid-run.
    await this.keepLocks(run.locks);
    run.s = await this.update(change(fresh), fresh.version);
  }

  private async audit(action: Interaction['action'], before: Suggestion, after: Suggestion, user: User): Promise<void> {
    await this.deps.interactions.append({
      suggestionId: before.id,
      id: this.deps.newId(),
      at: this.now(),
      action,
      userEmail: user.email,
      before,
      after,
    });
  }

  /**
   * Refuse to adjust a row while another suggestion's adjust of it stopped mid-write (`writing`, outcome unknown).
   * Otherwise two reimbursements of the same amount on one row (two friends each paying $20 of a $60 dinner) could
   * lose one: B writes 40, then A's retry sees 40, its own target price, and takes it as already applied. That one
   * must be retried (or rejected) first. Reads the `byStatus` index, which can lag a write by a moment: an A that
   * failed within that moment of B's approve could be missed (two people clicking within a second on one row).
   */
  private async assertNoAdjustInFlight(id: string, operations: readonly Operation[]): Promise<void> {
    // An adjust is identified by its row number and, since rows move, by its snapshot too.
    const keysOf = (op: AdjustOperation, rowNumbers: readonly (number | undefined)[]) => [
      ...rowNumbers.flatMap((n) => (n === undefined ? [] : [`${op.tabKey}#${n}`])),
      ...(op.rowRef ? [`${op.tabKey}#${canonical(op.rowRef.expected)}`] : []),
    ];
    const ours = new Set(operations.flatMap((op) => (op.type === 'adjust' ? keysOf(op, [op.rowRef?.rowNumber]) : [])));
    if (ours.size === 0) return;
    for (const status of ['publishing', 'publish_failed'] as const) {
      let cursor: string | undefined;
      do {
        const page = await this.deps.suggestions.listByStatus(status, { cursor });
        for (const other of page.items) {
          if (other.id === id) continue;
          for (const st of other.opStatus) {
            const op = other.operations[st.index];
            if (st.state !== 'writing' || op?.type !== 'adjust') continue;
            if (keysOf(op, [st.rowNumber, op.rowRef?.rowNumber]).some((k) => ours.has(k))) {
              throw new ServiceError(
                'invalid_state',
                'Another suggestion’s change to that row didn’t finish: retry or reject it first.',
                { suggestionId: other.id },
              );
            }
          }
        }
        cursor = page.cursor;
      } while (cursor !== undefined);
    }
  }

  private async takeLocks(id: string, operations: readonly Operation[]): Promise<Locks> {
    const names = [publishLockName(id), ...tabsOf(operations).map(sheetLockName)];
    const held: Locks = [];
    for (const name of names) {
      const lease = await this.deps.lock.acquire(name, PUBLISH_LOCK_TTL_MS);
      if (lease === undefined) {
        await this.release(held);
        throw new ServiceError('sheet_busy', 'Another publish is in progress: try again in a moment.');
      }
      held.push(lease);
    }
    return held;
  }

  /** Renew every lease before an operation; a lost one stops the publish (another retry may own it now). */
  private async keepLocks(locks: Locks): Promise<void> {
    for (const [i, lease] of locks.entries()) {
      const renewed = await this.deps.lock.renew(lease, PUBLISH_LOCK_TTL_MS);
      if (renewed === undefined) throw new PublishStop('lease_lost');
      locks[i] = renewed;
    }
  }

  private async release(locks: Locks): Promise<void> {
    for (const lease of locks) await this.deps.lock.release(lease).catch(() => false);
  }
}

// ---------- pure helpers ----------

function assertPublishable(operations: readonly Operation[], opts: { approve?: boolean } = {}): void {
  const problems = publishProblems(operations, opts);
  if (problems.length > 0) {
    throw new ServiceError('validation_failed', 'These operations can’t be published yet.', { problems });
  }
}

function invalidState(status: Suggestion['status'], verb: string): ServiceError {
  return new ServiceError('invalid_state', `A ${status} suggestion can’t be ${verb}.`, { status });
}

/** Spending and calcio tabs touched, in a fixed order (lock order). */
function tabsOf(operations: readonly Operation[]): TabKey[] {
  return [...new Set(operations.map((op) => op.tabKey))].sort();
}

function stateOf(s: Suggestion, index: number): OpStatus {
  return s.opStatus.find((o) => o.index === index) ?? { index, state: 'todo' };
}

function setState(list: readonly OpStatus[], index: number, st: Omit<OpStatus, 'index'>): OpStatus[] {
  const next = list.filter((o) => o.index !== index);
  next.push({ index, ...st });
  return next.sort((a, b) => a.index - b.index);
}

/** JSON with object keys sorted, so equal values compare equal whatever order their keys were built in. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
}

const sameJson = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function withoutError(s: Suggestion): Suggestion {
  const next = { ...s };
  delete next.publishError;
  return next;
}

function toStop(e: unknown): PublishStop {
  if (e instanceof PublishStop) return e;
  if (e instanceof SchemaMismatchError) return new PublishStop('schema_mismatch', e.tabKey);
  if (e instanceof RowNotEmptyError) return new PublishStop('row_not_empty', `${e.tabKey} row ${e.rowNumber}`);
  if (e instanceof RangeError) return new PublishStop('row_out_of_range');
  if (e instanceof GoogleApiError) return new PublishStop('sheets_error', e.message);
  if (e instanceof ServiceError && e.code === 'version_conflict') return new PublishStop('lease_lost');
  return new PublishStop('internal', describeError(e));
}
