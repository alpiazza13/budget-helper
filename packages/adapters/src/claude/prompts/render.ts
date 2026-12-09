/**
 * Shared pieces of the prompt templates (DESIGN §12 "Prompt contents"). Everything here becomes model input only:
 * it is never logged (CLAUDE.md rule 8).
 */
import type { LocalDate, MemoryEntry, SheetSpendingRow, SpendingTabKey } from '@budget-helper/contracts';
import { formatCents, formatTabDate } from '@budget-helper/domain';
import type { SuggestionContext } from '@budget-helper/app-services';

export const TAB_LABEL: Readonly<Record<SpendingTabKey, string>> = {
  spending: "spending (the owner's own spending)",
  partner_spending: "partner_spending (the partner's spending)",
};

/**
 * Angle brackets in untrusted text (an email, a calcio log) become look-alikes, so it can't close its `<email>` or
 * `<log>` block and open sections of its own. Amounts never contain them, so the fallback's amount check (run on the
 * unescaped text) is unaffected. Used on every text written by someone else: the calcio log and venues, the fallback's
 * email text, subject and sender domain, and (since `enrich-purchase@2`, issue #68) the card merchant and the Venmo
 * note, where `JSON.stringify` alone would leave `<` and `>` as they are. Also on every sheet value (rows, categories,
 * methods), because a row the owner approved may carry a note or merchant word for word (the placeholder
 * description when the AI is off or fails), and the sheet would then feed it into every later prompt.
 */
export const untag = (s: string): string => s.replace(/</g, '‹').replace(/>/g, '›');

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "2026-11-20 (Friday)": models are unreliable at working out weekdays themselves. */
export function dateWithWeekday(date: LocalDate): string {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay();
  return `${date} (${WEEKDAYS[day] ?? '?'})`;
}

/** One row as the sheet shows it: `11/20/2026 | lunch | Food | Bilt Card | $12.00 | `. */
export function rowLine(
  r: Pick<SheetSpendingRow, 'date' | 'description' | 'category' | 'method' | 'priceCents' | 'period'>,
): string {
  return [
    formatTabDate(r.date, 'M/D/YYYY'),
    r.description,
    r.category,
    r.method,
    formatCents(r.priceCents),
    r.period ?? '',
  ]
    .map((c) => untag(c.replace(/\s+/g, ' ').trim()))
    .join(' | ');
}

/** XML-ish section, the format Claude reads most reliably. */
export const section = (tag: string, body: string) =>
  `<${tag}>\n${body.trim() === '' ? '(none)' : body.trim()}\n</${tag}>`;

export function rulesSection(ctx: Pick<SuggestionContext, 'rulesText'>): string {
  return section('owner_rules', ctx.rulesText ?? 'No rules set yet: imitate the recent rows.');
}

/** Categories, methods and recent rows of each tab in `tabs`. */
export function tabSections(ctx: SuggestionContext, tabs: readonly SpendingTabKey[]): string {
  return tabs
    .map((tab) =>
      [
        `<tab name="${tab}">`,
        `Who: ${TAB_LABEL[tab]}. Columns: Date | Description | Category | Method | Price | Period`,
        section('categories_in_use', (ctx.vocab[tab] ?? []).map(untag).join('\n')),
        section('methods_in_use', (ctx.methods[tab] ?? []).map(untag).join('\n')),
        section('recent_rows_oldest_first', (ctx.recentRows[tab] ?? []).map(rowLine).join('\n')),
        '</tab>',
      ].join('\n'),
    )
    .join('\n\n');
}

export function memorySection(memory: readonly MemoryEntry[]): string {
  const lines = memory.flatMap((m) => (m.tabKey === 'calcio' ? [] : [`${m.tabKey}: ${rowLine(m.row)}`]));
  return section('earlier_approved_rows_for_this_merchant_newest_first', lines.join('\n'));
}

/** JSON Schema helpers for `output_config.format`. Every property is required; "absent" is `null`. */
export const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });
export const str = { type: 'string' } as const;
export const num = { type: 'number' } as const;
