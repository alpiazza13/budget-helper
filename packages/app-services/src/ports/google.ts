/*
 * Google ports (ARCHITECTURE §2): the budget inbox (Gmail) and the budget spreadsheet (Sheets). Implemented by
 * packages/adapters/src/google; services and their tests only see these interfaces.
 *
 * Errors thrown through these ports never contain email content, cell values, tab titles or URLs (CLAUDE.md rule 8):
 * Google's own error messages often quote the range, which includes the (private) partner tab title.
 */
import type {
  AppliedResolveAction,
  DecodedMessage,
  MfaOwesHeaders,
  ResolveAction,
  SpendingTabKey,
  TabKey,
} from '@budget-helper/contracts';
import type { RowFor, SheetRowResult } from '@budget-helper/domain';

/** What a `GoogleApiError` may say beyond status and reason: never free text. */
export interface GoogleErrorContext {
  /** The tab a Sheets call was about: its KEY, never its (possibly private) title. */
  tabKey?: TabKey | undefined;
  /** Google's machine-readable cause (`ErrorInfo.reason`), e.g. `RATE_LIMIT_EXCEEDED`, `SERVICE_DISABLED`. */
  detail?: string | undefined;
}

/**
 * A Google API call failed. `status` is the HTTP status (absent for network errors); `reason` a short code.
 * Example message: `sheets readHeader(partner_spending) failed: HTTP 403 PERMISSION_DENIED [SERVICE_DISABLED]`.
 */
export class GoogleApiError extends Error {
  override readonly name = 'GoogleApiError';
  readonly tabKey: TabKey | undefined;
  readonly detail: string | undefined;
  constructor(
    readonly api: 'gmail' | 'sheets',
    readonly operation: string,
    readonly status: number | undefined,
    /** Google's error status (`PERMISSION_DENIED`), OAuth error (`invalid_grant`) or network code (`ECONNRESET`). */
    readonly reason: string | undefined,
    context: GoogleErrorContext = {},
  ) {
    const where = context.tabKey ? `${operation}(${context.tabKey})` : operation;
    const what = status === undefined ? 'no response' : `HTTP ${status}`;
    super(
      `${api} ${where} failed: ${what}${reason ? ` ${reason}` : ''}${context.detail ? ` [${context.detail}]` : ''}`,
    );
    this.tabKey = context.tabKey;
    this.detail = context.detail;
  }
}

// ---------- Gmail ----------

/**
 * The Gmail token belongs to a different mailbox than `GMAIL_ACCOUNT` (e.g. a refresh token pasted from the wrong
 * account). Nothing was read or trashed. Names no addresses.
 */
export class WrongMailboxError extends Error {
  override readonly name = 'WrongMailboxError';
  constructor() {
    super('the Gmail token is for a different mailbox than GMAIL_ACCOUNT: re-run `pnpm gmail:authorize`');
  }
}

/** One fetched message: decoded content plus Gmail's bookkeeping. */
export interface FetchedMessage {
  message: DecodedMessage;
  threadId: string;
  /** The mailbox history ID of the message's last change. */
  historyId?: string;
  labelIds: string[];
}

export interface NewMessageIds {
  /** Message IDs added since the cursor, oldest first, without duplicates (Spam, Trash and drafts left out). */
  ids: string[];
  /** The cursor to store once these messages are processed. */
  nextHistoryId: string;
  /** True when the history cursor had expired and `messages.list` (all mail since `fallbackSince`) was used. */
  usedFallback: boolean;
}

/**
 * What `resolve` did: `resolved` with the action that ran (store it: the email is then never acted on again),
 * `disabled` under `none` (no request; the caller logs "would resolve"), or `not_found` (the message is gone).
 */
export type ResolveResult =
  { status: 'resolved'; action: AppliedResolveAction } | { status: 'disabled' } | { status: 'not_found' };

export interface MailPort {
  /** The mailbox's current history ID ("now"), e.g. for `pnpm sync:init --from-now`. */
  currentHistoryId(): Promise<string>;
  /**
   * Messages added since `historyId` (`history.list`, all pages). If Gmail no longer has that history (404), falls
   * back to listing all mail received after `fallbackSince`; callers pass their last success minus a
   * margin, since already-stored messages are skipped anyway.
   */
  listNewMessageIds(input: { historyId: string; fallbackSince: Date }): Promise<NewMessageIds>;
  /**
   * All messages received after `since` (Spam, Trash and drafts excluded), oldest first, with the mailbox's current
   * history ID read BEFORE listing as the cursor to store. For a first run that starts from a date
   * (`pnpm sync:init --since`); also the expired-history fallback.
   */
  listMessageIdsSince(since: Date): Promise<Omit<NewMessageIds, 'usedFallback'>>;
  /** The message, decoded from its raw MIME; `undefined` if it no longer exists. */
  getMessage(id: string): Promise<FetchedMessage | undefined>;
  /** `GMAIL_RESOLVE_ACTION`: what `resolve` does. Callers read it only to describe the action, never to decide. */
  readonly resolveAction: ResolveAction;
  /**
   * Resolve ONE message (never a thread, never a permanent delete: DESIGN §11), the one place the setting is applied:
   * `label` adds the `processed` label and marks it read in one request, `trash` moves it to Trash, `none` makes no
   * request and returns `disabled`. Whether an email is done is decided by the callers, identically in every mode.
   */
  resolve(id: string): Promise<ResolveResult>;
}

// ---------- Sheets ----------

/** Row 1 of the tab (A–F, or A–H) doesn't match the tab registry (DESIGN §10). Every write checks this first. */
export class SchemaMismatchError extends Error {
  override readonly name = 'SchemaMismatchError';
  constructor(readonly tabKey: TabKey) {
    super(`the ${tabKey} tab's header row does not match the tab registry`);
  }
}

/** A row write targeted a row that already has content in A–F; nothing was written. */
export class RowNotEmptyError extends Error {
  override readonly name = 'RowNotEmptyError';
  constructor(
    readonly tabKey: TabKey,
    readonly rowNumber: number,
  ) {
    super(`row ${rowNumber} of the ${tabKey} tab is not empty`);
  }
}

export type SheetColumn = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/** One non-empty row read from a tab. Rows that fail validation are returned with the reason, not dropped. */
export interface SheetRowRead<K extends TabKey> {
  /** 1-based sheet row number. */
  rowNumber: number;
  result: SheetRowResult<K>;
}

export interface SheetPort {
  /**
   * `MFA_MONEY_OWES_HEADERS`: the `mfa_money` tab's owes headers (columns E–G), which name people and so come from
   * config (ADR-0032). Needed to check that tab's header (`headersMatch`, `tabHeaders`); never logged.
   */
  readonly mfaOwesHeaders: MfaOwesHeaders;
  /** Row 1, from A to the tab's last column (F, or H for `mfa_money`), as displayed (trailing empty cells omitted). */
  readHeader(tabKey: TabKey): Promise<string[]>;
  /** Rows `fromRow..toRow` (1-based, inclusive, `fromRow >= 2`). Empty rows are skipped. */
  readRows<K extends TabKey>(tabKey: K, range: { fromRow: number; toRow: number }): Promise<SheetRowRead<K>[]>;
  /** The row after the last non-empty cell in column A (at least 2). Never `values.append` (DESIGN §10). */
  findNextEmptyRow(tabKey: TabKey): Promise<number>;
  /**
   * Write the tab's columns (A–F, or A–H for `mfa_money`) of `rowNumber` with `USER_ENTERED`. Checks the header first and refuses a row that has any content. If
   * the row is past the end of a full tab, first adds the missing blank rows (at most 10) at the bottom (ADR-0017).
   * @throws SchemaMismatchError, RowNotEmptyError, GoogleApiError, RangeError (row too far past the end)
   */
  writeRow<K extends TabKey>(tabKey: K, rowNumber: number, row: RowFor<K>): Promise<void>;
  /**
   * Write one cell in A–F (an adjusted price: adjusts are on spending tabs only, so the wider `mfa_money` never needs it). Text is always written as plain text (leading apostrophe), so a
   * date can't be written through this; an empty string (clearing a cell) is refused.
   * @throws SchemaMismatchError, GoogleApiError, RangeError
   */
  writeCell(tabKey: TabKey, rowNumber: number, column: SheetColumn, value: number | string): Promise<void>;
  /** Distinct Category values (column C) in the last 500 rows, most used first (the fallback for `readDropdownLists`). */
  readCategoryVocab(tabKey: SpendingTabKey): Promise<string[]>;
  /**
   * The options of the Category (C) and Method (D) columns' Table dropdowns, in the sheet's order. A column without
   * a usable dropdown gives a value-free reason instead; only a failed request throws.
   * @throws GoogleApiError
   */
  readDropdownLists(tabKey: SpendingTabKey): Promise<DropdownLists>;
  /**
   * The "Grocery stores tracked" tab's store names (issue #43): column A below a header of exactly `Store Name`,
   * trimmed, blanks and repeats dropped, in the sheet's order. Read-only: that tab is never written. Without
   * `TAB_GROCERY_STORES_TITLE` it makes no request (`not_configured`); a header that isn't `Store Name` gives
   * `header_mismatch`; only a failed request (e.g. no tab with that title) throws.
   * @throws GoogleApiError
   */
  readGroceryStores(): Promise<GroceryStoresRead>;
}

export type GroceryStoresRead =
  { ok: true; stores: string[] } | { ok: false; reason: 'not_configured' | 'header_mismatch' };

/**
 * Why a column has no list to read: no Table on the tab starts at row 1 and covers the column (`no_table`), more
 * than one does (`several_tables`), the column isn't a dropdown (`not_dropdown`), its rule isn't a plain list (e.g.
 * `ONE_OF_RANGE`, a list kept in another range: `rule_type`), or the list has no options (`empty_list`).
 */
export type DropdownMissingReason = 'no_table' | 'several_tables' | 'not_dropdown' | 'rule_type' | 'empty_list';
export type DropdownList = { ok: true; options: string[] } | { ok: false; reason: DropdownMissingReason };
export interface DropdownLists {
  category: DropdownList;
  method: DropdownList;
}
