// Display text for the UI. Budget dates are shown the way the sheet writes them (M/D/YYYY, DESIGN §4.1).
import {
  DEFAULT_PARTNER_TAB_LABEL,
  type Operation,
  type Suggestion,
  type SuggestionKind,
  type TabKey,
  type WarningCode,
} from '@budget-helper/contracts';
import { formatCents, formatTabDate } from '@budget-helper/domain';

export type TabLabels = Readonly<Record<TabKey, string>>;

/**
 * The tabs' names in the app. `partner_spending`'s comes from `PARTNER_TAB_LABEL` (the sync status) and may contain
 * the partner's name, so it is never built into the bundle; components get it through `useTabLabels()`.
 */
export function tabLabels(partnerTabLabel: string = DEFAULT_PARTNER_TAB_LABEL): TabLabels {
  return { spending: 'Spending', partner_spending: partnerTabLabel, calcio: 'Calcio', mfa_money: 'MFA money' };
}

/** The default names, before the sync status has loaded. */
export const DEFAULT_TAB_LABELS: TabLabels = tabLabels();

export const KIND_LABEL: Record<SuggestionKind, string> = {
  purchase: 'Card purchase',
  venmo_payment: 'Venmo payment',
  reimbursement: 'Reimbursement',
  calcio: 'Calcio',
  fallback: 'Unrecognized email',
  manual: 'Added from email',
};

export const WARNING_LABEL: Record<WarningCode, string> = {
  possible_duplicate: 'Possible duplicate',
  needs_review: 'Needs review',
  new_category: 'New category',
  no_candidate_row: 'No matching row',
  processing_error: 'Processing error',
  grocery_store: 'Grocery store',
};

export function formatDate(localDate: string): string {
  return formatTabDate(localDate, 'M/D/YYYY');
}

export { formatCents };

/**
 * "just now", "12 min ago", "3 h ago", "2 days ago", for an instant (ISO string or epoch ms, like an email's
 * `internalDate`). For audit and receive times, never for budget dates.
 */
export function timeAgo(instant: string | number, now: number): string {
  const at = typeof instant === 'number' ? instant : Date.parse(instant);
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

export interface SuggestionSummary {
  tab?: TabKey;
  date?: string;
  description: string;
  amountCents?: number;
  method?: string;
  /** How many more operations there are after the first. */
  more: number;
}

function summarizeOp(op: Operation): Omit<SuggestionSummary, 'more'> {
  if (op.type === 'adjust') {
    return {
      tab: op.tabKey,
      ...(op.rowRef ? { date: op.rowRef.expected.date } : {}),
      description: op.rowRef ? `Reimburse “${op.rowRef.expected.description}”` : 'Reimbursement (row not picked yet)',
      amountCents: op.deltaCents,
    };
  }
  if (op.tabKey === 'calcio') {
    return {
      tab: 'calcio',
      date: op.row.date,
      description: op.row.notes || op.row.location,
      amountCents: op.row.priceCents,
    };
  }
  if (op.tabKey === 'mfa_money') {
    return { tab: 'mfa_money', date: op.row.date, description: op.row.item, amountCents: op.row.priceCents };
  }
  return {
    tab: op.tabKey,
    date: op.row.date,
    description: op.row.description,
    amountCents: op.row.priceCents,
    method: op.row.method,
  };
}

/** What an inbox card shows: the first operation, or the fallback's partial draft when there are none. */
export function summarize(s: Suggestion): SuggestionSummary {
  const [first, ...rest] = s.operations;
  if (first) return { ...summarizeOp(first), more: rest.length };
  const d = s.draft;
  return {
    ...(d?.tabKey ? { tab: d.tabKey } : {}),
    ...(d?.date ? { date: d.date } : {}),
    description: d?.description || 'Needs a row',
    ...(d?.priceCents === undefined ? {} : { amountCents: d.priceCents }),
    ...(d?.method ? { method: d.method } : {}),
    more: 0,
  };
}
