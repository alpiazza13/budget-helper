import type { Suggestion } from '@budget-helper/contracts';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { usePartnerReviewLabel } from '../../api/queries';
import { Badge } from '../../components/ui/badge';
import { formatCents, formatDate, KIND_LABEL, summarize, TAB_LABEL, WARNING_LABEL } from '../../format';
import { cn } from '../../lib/utils';

/**
 * One suggestion in a list: tab, date, description, amount, method, warnings, confidence. `to` is where it opens
 * (the inbox's `/suggestions/:id` by default; History passes its own), `footer` an extra line (e.g. when it was
 * published).
 */
export function SuggestionCard({
  suggestion: s,
  selected,
  to = `/suggestions/${s.id}`,
  footer,
}: {
  suggestion: Suggestion;
  selected: boolean;
  to?: string;
  footer?: ReactNode;
}) {
  const sum = summarize(s);
  const partnerLabel = usePartnerReviewLabel();
  // Only while it waits for the partner; a published or rejected one keeps the flag stored (owner decision D2).
  const flagged = s.status === 'pending' && s.askPartner !== undefined;
  return (
    <Link
      to={to}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'bg-card hover:bg-accent block rounded-lg border p-3 text-sm shadow-sm transition-colors',
        selected && 'border-primary bg-accent',
      )}
    >
      <div className="flex items-center gap-2">
        <Badge variant="outline">{sum.tab ? TAB_LABEL[sum.tab] : 'No tab'}</Badge>
        <span className="text-muted-foreground">{sum.date ? formatDate(sum.date) : KIND_LABEL[s.kind]}</span>
        <span className="ml-auto font-medium tabular-nums">
          {sum.amountCents === undefined ? '—' : formatCents(sum.amountCents)}
        </span>
      </div>
      <div className="mt-1 truncate font-medium">{sum.description}</div>
      <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-1 text-xs">
        {sum.method ? <span>{sum.method}</span> : null}
        {sum.more > 0 ? <span>+{sum.more} more</span> : null}
        <span className="ml-auto">{Math.round(s.confidence * 100)}%</span>
      </div>
      {s.warnings.length > 0 || flagged ? (
        <div className="mt-2 flex flex-wrap gap-1">
          {flagged ? <Badge variant="secondary">{partnerLabel}</Badge> : null}
          {[...new Set(s.warnings.map((w) => w.code))].map((code) => (
            <Badge key={code} variant="warning">
              {WARNING_LABEL[code]}
            </Badge>
          ))}
        </div>
      ) : null}
      {footer === undefined ? null : <div className="text-muted-foreground mt-1 text-xs">{footer}</div>}
    </Link>
  );
}
