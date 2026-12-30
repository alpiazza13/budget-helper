/**
 * The suggestion editor's form model (ARCHITECTURE §7): operations ↔ form fields, and validation. Pure, so it is
 * unit-tested without a browser.
 *
 * - Fields are text as typed; amounts become integer cents only through the domain's `parseMoneyToCents` (never
 *   floating-point maths), and every row is checked against the strict contracts schema the API uses.
 * - Category and Method are strict picks from the tab's lists (`GET /meta/tabs`, owner decision Stage 7a). A value
 *   the AI proposed that isn't in the list is an error until something from the list is picked. Only if a list is
 *   empty (the sheet couldn't be read) is any non-blank value accepted.
 * - Rows can be added to any pending suggestion, always at the end ("+ Add row", issue #39, ADR-0031), and a row to
 *   add can be removed unless it is the only row left or a reimbursement comes after it. Edits keep each adjust's
 *   picked row by position (`withStoredRowRefs`), so an adjust must never move: adding at the end and removing only
 *   rows with no adjust after them keep every adjust at its index. Adjusts themselves are never added or removed.
 * - A row can go to the MFA money tab (issue #40, ADR-0032): Item · Date · Price · Who Paid · three owes amounts ·
 *   notes. Who Paid picks one of the three people named by the owes headers, or takes another name; the owes amounts
 *   may be blank or negative, and "Split price" fills them (`mfaSplit`). MFA rows are left out of the rows total.
 */
import {
  CalcioRow,
  MfaMoneyRow,
  SpendingRow,
  type DraftRow,
  type MfaPeople,
  type Operation,
  type RowRef,
  type SpendingTabKey,
  type Suggestion,
  type TabKey,
  type TabMeta,
} from '@budget-helper/contracts';
import { formatCents, isGroceries, isGroceriesWithoutPeriod, mfaSplit, parseMoneyToCents } from '@budget-helper/domain';

export interface SpendingFields {
  date: string;
  description: string;
  category: string;
  method: string;
  price: string;
  period: string;
}

export interface CalcioFields {
  date: string;
  duration: string;
  location: string;
  price: string;
  notes: string;
  period: string;
}

export interface MfaFields {
  item: string;
  date: string;
  price: string;
  whoPaid: string;
  /** Columns E, F, G as typed; blank = an empty cell. */
  owes: [string, string, string];
  notes: string;
}

export type OpDraft =
  /** `tabKey: null`: no tab chosen yet (unknown card, or a fallback draft without one). */
  | { type: 'append-spending'; tabKey: SpendingTabKey | null; fields: SpendingFields }
  | { type: 'append-calcio'; fields: CalcioFields }
  | { type: 'append-mfa'; fields: MfaFields }
  /** `rowRef` is the stored one, shown read-only; only pick-row changes it. */
  | { type: 'adjust'; tabKey: SpendingTabKey; delta: string; rowRef?: RowRef };

export type FieldErrors = Partial<Record<string, string>>;

export interface Choices {
  categories: readonly string[];
  methods: readonly string[];
  /** Period options of a `groceries` row (issue #43); absent or empty when the list is off or couldn't be read. */
  groceryStores?: readonly string[];
  /** Period options for the selected spending tab (issue #74). */
  periods: readonly string[];
}

export const NO_CHOICES: Choices = { categories: [], methods: [], periods: [] };

/** The Period error of a `groceries` row left blank (issue #43, owner decision: required). */
export const GROCERIES_PERIOD_ERROR = 'Pick the store: a groceries row needs one';

/** True when Period should be the store list: a spending row whose Description is exactly `groceries`, with a list. */
export function periodIsStorePick(description: string, choices: Choices): boolean {
  return isGroceries(description) && (choices.groceryStores ?? []).length > 0;
}

/** `-3000` → `-30.00`: the text an amount field starts with. */
export function centsToInput(cents: number): string {
  return formatCents(cents).replace('$', '').replaceAll(',', '');
}

export function fromOperation(op: Operation): OpDraft {
  if (op.type === 'adjust') {
    return {
      type: 'adjust',
      tabKey: op.tabKey,
      delta: centsToInput(op.deltaCents),
      ...(op.rowRef === undefined ? {} : { rowRef: op.rowRef }),
    };
  }
  if (op.tabKey === 'mfa_money') {
    const r = op.row;
    return {
      type: 'append-mfa',
      fields: {
        item: r.item,
        date: r.date,
        price: centsToInput(r.priceCents),
        whoPaid: r.whoPaid,
        owes: r.owesCents.map((c) => (c === null ? '' : centsToInput(c))) as [string, string, string],
        notes: r.notes ?? '',
      },
    };
  }
  if (op.tabKey === 'calcio') {
    const r = op.row;
    return {
      type: 'append-calcio',
      fields: {
        date: r.date,
        duration: String(r.durationMinutes),
        location: r.location,
        price: centsToInput(r.priceCents),
        notes: r.notes,
        period: r.period ?? '',
      },
    };
  }
  const r = op.row;
  return {
    type: 'append-spending',
    tabKey: op.tabKey,
    fields: {
      date: r.date,
      description: r.description,
      category: r.category,
      method: r.method,
      price: centsToInput(r.priceCents),
      period: r.period ?? '',
    },
  };
}

/** The first row of a suggestion with no operations, prefilled from the fallback's partial draft if there is one. */
export function newAppendDraft(draft?: DraftRow): OpDraft {
  return {
    type: 'append-spending',
    tabKey: draft?.tabKey ?? null,
    fields: {
      date: draft?.date ?? '',
      description: draft?.description ?? '',
      category: draft?.category ?? '',
      method: draft?.method ?? '',
      price: draft?.priceCents === undefined ? '' : centsToInput(draft.priceCents),
      period: draft?.period ?? '',
    },
  };
}

/**
 * "+ Add row" (issue #39): the row added at the end. It copies the last row to add (date, description, category,
 * method, period; from a calcio row only the date and period) but leaves the tab and price blank, so a split across
 * the two spending tabs can't keep the wrong tab or double the amount by mistake (owner decision).
 */
export function addedRowDraft(drafts: readonly OpDraft[]): OpDraft {
  const last = drafts.findLast((d) => d.type !== 'adjust');
  const blank = newAppendDraft();
  if (last === undefined || blank.type !== 'append-spending') return blank;
  if (last.type === 'append-calcio') {
    return { ...blank, fields: { ...blank.fields, date: last.fields.date, period: last.fields.period } };
  }
  if (last.type === 'append-mfa') {
    return { ...blank, fields: { ...blank.fields, date: last.fields.date, description: last.fields.item } };
  }
  return { ...blank, fields: { ...last.fields, price: '' } };
}

/**
 * The price an MFA row moved to at index `i` starts with when it has none: the nearest row before it with a price
 * (owner decision Q6: a row added for the MFA tab is usually the same money as the purchase's row).
 */
export function priceBefore(drafts: readonly OpDraft[], i: number): string {
  const before = drafts.slice(0, i).findLast((d) => d.type !== 'adjust' && d.fields.price.trim() !== '');
  return before === undefined || before.type === 'adjust' ? '' : before.fields.price;
}

/**
 * Whether row `i` may be removed: a row to add (never an adjust), not the only row left, and with no adjust after it,
 * so no adjust shifts position and loses or swaps its picked row (`withStoredRowRefs`). Removing everything is a
 * Reject.
 */
export function canRemoveRow(drafts: readonly OpDraft[], i: number): boolean {
  const d = drafts[i];
  if (d === undefined || d.type === 'adjust' || drafts.length < 2) return false;
  return !drafts.slice(i + 1).some((x) => x.type === 'adjust');
}

/**
 * The amount the email shows, for comparing a split's total with it: a card purchase or a plain Venmo payment
 * (the payer's row). Not for reimbursements (an adjust plus a row of a different meaning), calcio or manual ones.
 */
export function emailAmountCents(s: Pick<Suggestion, 'kind' | 'parsedEvent'>): number | undefined {
  const e = s.parsedEvent;
  if (s.kind === 'purchase' && e?.type === 'card_purchase') return e.amountCents;
  if (s.kind === 'venmo_payment' && e?.type === 'venmo_payment') return e.amountCents;
  return undefined;
}

/** The spending and calcio rows to add: what the email's amount is compared with. MFA rows track the same money
 * again, or move it off the budget, so they never count (owner decision D3, issue #40). */
export const countsTowardTotal = (d: OpDraft) => d.type === 'append-spending' || d.type === 'append-calcio';

/** The total of the rows to add (not MFA rows), in cents; `undefined` while any of their prices isn't an amount yet. */
export function rowsTotalCents(drafts: readonly OpDraft[]): number | undefined {
  let total = 0;
  for (const d of drafts) {
    if (!countsTowardTotal(d)) continue;
    const cents = parseMoneyToCents(d.fields.price);
    if (cents === undefined) return undefined;
    total += cents;
  }
  return total;
}

/** A row's main text: the description, calcio's notes or the MFA item, carried over when the tab changes. */
function mainText(d: Exclude<OpDraft, { type: 'adjust' }>): string {
  if (d.type === 'append-calcio') return d.fields.notes;
  if (d.type === 'append-mfa') return d.fields.item;
  return d.fields.description;
}

/**
 * Move an append to another tab. Between the two spending tabs nothing else changes; otherwise the date and price
 * carry over and the description becomes calcio's notes or the MFA item (or back). An MFA row starts with Who Paid
 * set to `opts.defaultPayer` and blank owes amounts, and takes `opts.price` when the row has no price yet (Q6).
 */
export function changeTab(
  d: OpDraft,
  tab: TabKey,
  opts: { defaultPayer?: string | undefined; price?: string | undefined } = {},
): OpDraft {
  if (d.type === 'adjust') return d;
  const text = mainText(d);
  const { date, price } = d.fields;
  const period = d.type === 'append-mfa' ? '' : d.fields.period;
  if (tab === 'calcio') {
    if (d.type === 'append-calcio') return d;
    return { type: 'append-calcio', fields: { date, duration: '', location: '', price, notes: text, period } };
  }
  if (tab === 'mfa_money') {
    if (d.type === 'append-mfa') return d;
    return {
      type: 'append-mfa',
      fields: {
        item: text,
        date,
        price: price.trim() === '' ? (opts.price ?? '') : price,
        whoPaid: opts.defaultPayer ?? '',
        owes: ['', '', ''],
        notes: '',
      },
    };
  }
  if (d.type === 'append-spending') return { ...d, tabKey: tab };
  return {
    type: 'append-spending',
    tabKey: tab,
    fields: { date, description: text, category: '', method: '', price, period },
  };
}

/**
 * "Split price": the MFA row with its owes amounts filled from its price, payer and the people ticked (`mfaSplit`);
 * `undefined` when it can't be split (no valid price, Who Paid isn't one of the three, fewer than two ticked or only
 * the payer), which is when the button is disabled.
 */
export function splitFields(f: MfaFields, people: MfaPeople, between: readonly string[]): MfaFields | undefined {
  const priceCents = parseMoneyToCents(f.price);
  if (priceCents === undefined) return undefined;
  const r = mfaSplit({ priceCents, payer: f.whoPaid, between, people });
  if (!r.ok) return undefined;
  return { ...f, owes: r.owesCents.map((c) => (c === null ? '' : centsToInput(c))) as [string, string, string] };
}

export function tabOf(d: OpDraft): TabKey | null {
  if (d.type === 'append-calcio') return 'calcio';
  if (d.type === 'append-mfa') return 'mfa_money';
  return d.tabKey;
}

export function choicesFor(tabs: readonly TabMeta[] | undefined, tab: TabKey | null): Choices {
  const meta = tabs?.find((t) => t.tabKey === tab);
  return meta
    ? { categories: meta.categories, methods: meta.methods, groceryStores: meta.groceryStores, periods: meta.periods }
    : NO_CHOICES;
}

/** The options a pick field shows: the list, or (only when the list is empty) the current value by itself. */
export function pickOptions(list: readonly string[], current: string): string[] {
  if (list.length > 0) return [...list];
  return current.trim() === '' ? [] : [current];
}

/** Zod's field names → the form's. */
const FIELD_OF: Record<string, string> = { priceCents: 'price', durationMinutes: 'duration' };

function zodErrors(issues: readonly { path: readonly PropertyKey[] }[], into: FieldErrors): void {
  for (const issue of issues) {
    const key = String(issue.path[0] ?? '');
    const field = FIELD_OF[key] ?? key;
    into[field] ??= ['description', 'location', 'item', 'whoPaid'].includes(field) ? 'Required' : 'Invalid value';
  }
}

function pick(errors: FieldErrors, field: string, value: string, list: readonly string[], noun: string): void {
  if (value.trim() === '') errors[field] = `Pick a ${noun}`;
  // Name the proposed value (e.g. the AI's new category): the select can't show a value that isn't an option.
  else if (list.length > 0 && !list.includes(value)) errors[field] = `“${value}” isn't in the list: pick a ${noun}`;
}

function money(errors: FieldErrors, field: string, text: string): number | undefined {
  const cents = parseMoneyToCents(text);
  if (cents === undefined) errors[field] = text.trim() === '' ? 'Required' : 'Not an amount (e.g. 12.34)';
  return cents;
}

export type OpResult = { ok: true; op: Operation } | { ok: false; errors: FieldErrors };

export function toOperation(d: OpDraft, choices: Choices): OpResult {
  const errors: FieldErrors = {};
  if (d.type === 'adjust') {
    const delta = money(errors, 'delta', d.delta);
    if (delta === 0) errors['delta'] = 'Must not be zero';
    if (delta === undefined || delta === 0) return { ok: false, errors };
    return {
      ok: true,
      op: { type: 'adjust', tabKey: d.tabKey, deltaCents: delta, ...(d.rowRef ? { rowRef: d.rowRef } : {}) },
    };
  }
  if (d.type === 'append-mfa') {
    const f = d.fields;
    const priceCents = money(errors, 'price', f.price);
    // Blank owes cells stay blank (null); anything typed must be an amount. Errors are `owes0`..`owes2`.
    const owesCents = f.owes.map((text, i) => {
      if (text.trim() === '') return null;
      const cents = parseMoneyToCents(text);
      if (cents === undefined) errors[`owes${i}`] = 'Not an amount (e.g. -12.34)';
      return cents ?? null;
    });
    const parsed = MfaMoneyRow.safeParse({
      item: f.item,
      date: f.date,
      priceCents: priceCents ?? 0,
      whoPaid: f.whoPaid,
      owesCents,
      notes: f.notes,
    });
    if (!parsed.success) zodErrors(parsed.error.issues, errors);
    if (Object.keys(errors).length > 0 || !parsed.success) return { ok: false, errors };
    return { ok: true, op: { type: 'append', tabKey: 'mfa_money', row: parsed.data } };
  }
  if (d.type === 'append-calcio') {
    const f = d.fields;
    const priceCents = money(errors, 'price', f.price);
    const duration = /^\d+$/.test(f.duration.trim()) ? Number(f.duration.trim()) : undefined;
    if (duration === undefined) errors['duration'] = f.duration.trim() === '' ? 'Required' : 'Whole minutes';
    const parsed = CalcioRow.safeParse({
      date: f.date,
      durationMinutes: duration ?? -1,
      location: f.location,
      priceCents: priceCents ?? 0,
      notes: f.notes,
      period: f.period,
    });
    if (!parsed.success) zodErrors(parsed.error.issues, errors);
    if (Object.keys(errors).length > 0 || !parsed.success) return { ok: false, errors };
    return { ok: true, op: { type: 'append', tabKey: 'calcio', row: parsed.data } };
  }
  const f = d.fields;
  if (d.tabKey === null) errors['tab'] = 'Pick a tab';
  pick(errors, 'category', f.category, choices.categories, 'category');
  pick(errors, 'method', f.method, choices.methods, 'method');
  const priceCents = money(errors, 'price', f.price);
  const parsed = SpendingRow.safeParse({
    date: f.date,
    description: f.description,
    category: f.category,
    method: f.method,
    priceCents: priceCents ?? 0,
    period: f.period,
  });
  if (!parsed.success) zodErrors(parsed.error.issues, errors);
  if (Object.keys(errors).length > 0 || !parsed.success || d.tabKey === null) return { ok: false, errors };
  return { ok: true, op: { type: 'append', tabKey: d.tabKey, row: parsed.data } };
}

export interface FormCheck {
  /** Present only when every row is valid. */
  operations?: Operation[];
  /** Field errors per row. */
  errors: FieldErrors[];
  /** Why Approve is disabled, in plain words (empty when it can be approved). */
  blockers: string[];
}

export function checkForm(drafts: readonly OpDraft[], tabs: readonly TabMeta[] | undefined): FormCheck {
  const results = drafts.map((d) => toOperation(d, choicesFor(tabs, tabOf(d))));
  const errors = results.map((r) => (r.ok ? {} : r.errors));
  const blockers: string[] = [];
  if (drafts.length === 0) blockers.push('Add a row first.');
  if (results.some((r) => !r.ok)) blockers.push('Fix the highlighted fields.');
  // A groceries row needs its store before Approve (issue #43), but stays a valid row, so Save and "Done, submit
  // review" still work (e.g. to ask the partner which store it was). Any store will do (owner decision D2).
  const storeMissing = drafts.flatMap((d, i) =>
    d.type === 'append-spending' && isGroceriesWithoutPeriod(d.fields) ? [i] : [],
  );
  for (const i of storeMissing) errors[i] = { ...errors[i], period: GROCERIES_PERIOD_ERROR };
  if (storeMissing.length > 0) blockers.push('Pick the store for each groceries row.');
  if (drafts.some((d) => d.type === 'adjust' && d.rowRef === undefined)) {
    blockers.push('Pick the original row for each reimbursement.');
  }
  const valid = results.flatMap((r) => (r.ok ? [r.op] : []));
  return { ...(valid.length === results.length ? { operations: valid } : {}), errors, blockers };
}

/** True when the drafts differ from what the suggestion has stored. */
export function isDirty(initial: readonly OpDraft[], current: readonly OpDraft[]): boolean {
  return JSON.stringify(initial) !== JSON.stringify(current);
}
