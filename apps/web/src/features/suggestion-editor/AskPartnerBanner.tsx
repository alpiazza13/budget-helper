import type { AskPartner } from '@budget-helper/contracts';
import { Badge } from '../../components/ui/badge';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';

/** A flagged suggestion's question, who asked and when (item 4 before Stage 8). */
export function AskPartnerBanner({ flag, label }: { flag: AskPartner; label: string }) {
  const now = useNow();
  return (
    <div role="note" aria-label={label} className="border-warning/40 bg-warning/10 rounded-md border p-3 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant="warning">{label}</Badge>
        <span className="text-muted-foreground">
          by {flag.by} · <time dateTime={flag.at}>{timeAgo(flag.at, now)}</time>
        </span>
      </p>
      {flag.question === undefined ? null : <p className="mt-1">{flag.question}</p>}
    </div>
  );
}
