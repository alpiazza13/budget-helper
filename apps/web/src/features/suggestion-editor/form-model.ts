/**
 * The suggestion editor's form model (ARCHITECTURE §7): operations ↔ form fields, and validation. Pure, so it is
 * unit-tested without a browser.
 *
 * - Fields are text as typed; amounts become integer cents only through the domain's `parseMoneyToCents` (never
 *   floating-point maths), and every row is checked against the strict contracts schema the API uses.
 * - Category and Method are strict picks from the tab's lists (`GET /meta/tabs`, owner decision Stage 7a). A value
 *   the AI proposed that isn't in the list is an error until something from the list is picked. Only if a list is
 *   empty (the sheet couldn't be read) is any non-blank value accepted.
 * - The editor never adds or removes operations, except adding the first row of a suggestion that has none (an
 *   unknown card, or a fallback draft). Edits keep each adjust's picked row by position (`withStoredRowRefs`), so a
 *   removed operation could shift a picked row onto a different reimbursement.
 */
import {
  CalcioRow,
  SpendingRow,
  type DraftRow,
  type Operation,
  type RowRef,
  type SpendingTabKey,
  type TabKey,
  type TabMeta,
} from '@budget-helper/contracts';
import { formatCents, parseMoneyToCents } from '@budget-helper/domain';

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

export type OpDraft =
  /** `tabKey: null`: no tab chosen yet (unknown card, or a fallback draft without one). */
  | { type: 'append-spending'; tabKey: SpendingTabKey | null; fields: SpendingFields }
  | { type: 'append-calcio'; fields: CalcioFields }
  /** `rowRef` is the stored one, shown read-only; only pick-row changes it. */
  | { type: 'adjust'; tabKey: SpendingTabKey; delta: string; rowRef?: RowRef };

export type FieldErrors = Partial<Record<string, string>>;

export interface Choices {
  categories: readonly string[];
  methods: readonly string[];
}

export const NO_CHOICES: Choices = { categories: [], methods: [] };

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

/** Move an append to another tab. Between the two spending tabs nothing else changes; to or from calcio the
 * date and price carry over, and the description becomes the notes (or back). */
export function changeTab(d: OpDraft, tab: TabKey): OpDraft {
  if (d.type === 'adjust') return d;
  if (tab === 'calcio') {
    if (d.type === 'append-calcio') return d;
    const f = d.fields;
    return {
      type: 'append-calcio',
      fields: { date: f.date, duration: '', location: '', price: f.price, notes: f.description, period: f.period },
    };
  }
  if (d.type === 'append-spending') return { ...d, tabKey: tab };
  const f = d.fields;
  return {
    type: 'append-spending',
    tabKey: tab,
    fields: { date: f.date, description: f.notes, category: '', method: '', price: f.price, period: f.period },
  };
}

export function tabOf(d: OpDraft): TabKey | null {
  return d.type === 'append-calcio' ? 'calcio' : d.tabKey;
}

export function choicesFor(tabs: readonly TabMeta[] | undefined, tab: TabKey | null): Choices {
  const meta = tabs?.find((t) => t.tabKey === tab);
  return meta ? { categories: meta.categories, methods: meta.methods } : NO_CHOICES;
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
    into[field] ??= field === 'description' || field === 'location' ? 'Required' : 'Invalid value';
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
