/**
 * "What changed" for one Interaction (History, Stage 7b): the operations' fields before → after, in display form
 * (`Price: $40.00 → $38.50`). Interactions store whole suggestion snapshots (`before`/`after`); one that doesn't parse
 * (an older shape) gives no lines rather than an error.
 */
import { Operation } from '@budget-helper/contracts';
import { z } from 'zod';
import { formatCents, formatDate, type TabLabels } from '../../format';

const Snapshot = z.looseObject({ operations: z.array(Operation) });

type Field = { label: string; value: (op: Operation) => string | undefined };

const rowField =
  (key: string, show: (v: unknown) => string = String): Field['value'] =>
  (op) => {
    if (op.type !== 'append') return undefined;
    const row: Record<string, unknown> = op.row;
    const v = row[key];
    return v === undefined || v === '' ? undefined : show(v);
  };

/** One owes column of an MFA row (issue #40); labelled by column letter, since the headers name people. */
const owesField =
  (i: number): Field['value'] =>
  (op) => {
    if (op.type !== 'append' || op.tabKey !== 'mfa_money') return undefined;
    const c = op.row.owesCents[i];
    return c === null || c === undefined ? undefined : formatCents(c);
  };

const fields = (labels: TabLabels): Field[] => [
  { label: 'Tab', value: (op) => labels[op.tabKey] },
  { label: 'Item', value: rowField('item') },
  { label: 'Date', value: rowField('date', (v) => formatDate(String(v))) },
  { label: 'Description', value: rowField('description') },
  { label: 'Who Paid', value: rowField('whoPaid') },
  { label: 'Owes (column E)', value: owesField(0) },
  { label: 'Owes (column F)', value: owesField(1) },
  { label: 'Owes (column G)', value: owesField(2) },
  { label: 'Category', value: rowField('category') },
  { label: 'Method', value: rowField('method') },
  { label: 'Duration', value: rowField('durationMinutes', (v) => `${String(v)} min`) },
  { label: 'Location', value: rowField('location') },
  { label: 'Price', value: rowField('priceCents', (v) => formatCents(Number(v))) },
  { label: 'Notes', value: rowField('notes') },
  { label: 'Period', value: rowField('period') },
  {
    label: 'Reimbursement',
    value: (op) => (op.type === 'adjust' ? formatCents(op.deltaCents) : undefined),
  },
  {
    label: 'Row',
    value: (op) => (op.type === 'adjust' && op.rowRef ? String(op.rowRef.rowNumber) : undefined),
  },
];

const shown = (v: string | undefined) => v ?? '(blank)';

/** `labels`: the tabs' names now (`useTabLabels`), so a tab change reads with today's partner tab name. */
export function changes(before: unknown, after: unknown, labels: TabLabels): string[] {
  const b = Snapshot.safeParse(before);
  const a = Snapshot.safeParse(after);
  if (!b.success || !a.success) return [];
  const FIELDS = fields(labels);
  const ops = Math.max(b.data.operations.length, a.data.operations.length);
  const out: string[] = [];
  for (let i = 0; i < ops; i++) {
    const prefix = ops > 1 ? `Row ${i + 1}: ` : '';
    const was = b.data.operations[i];
    const now = a.data.operations[i];
    if (was === undefined && now !== undefined) {
      out.push(`${prefix}added`);
      continue;
    }
    if (was !== undefined && now === undefined) {
      out.push(`${prefix}removed`);
      continue;
    }
    if (was === undefined || now === undefined) continue;
    for (const f of FIELDS) {
      const x = f.value(was);
      const y = f.value(now);
      if (x !== y) out.push(`${prefix}${f.label}: ${shown(x)} → ${shown(y)}`);
    }
  }
  return out;
}
