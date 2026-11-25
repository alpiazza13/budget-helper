/**
 * Publishes that need a hand, above the inbox (Stage 7a; the full "Needs attention" screen is 7b):
 * `publish_failed` with the reason and Retry, and `publishing` left by a crash, with Retry once its 2-minute lock
 * has expired (nothing resumes it automatically, ADR-0020).
 */
import type { Suggestion } from '@budget-helper/contracts';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { describeError, describePublishError } from '../../api/messages';
import { useRetry, useSuggestionList } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { summarize, timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';
import { cn } from '../../lib/utils';
import { useCanWrite } from '../auth/me-context';
import { announcePublishResult, isStuckPublishing } from '../suggestion-editor/publish-result';

export function PublishProblems({ selectedId }: { selectedId: string | undefined }) {
  const failed = useSuggestionList('publish_failed', { refetchInterval: 60_000 });
  const publishing = useSuggestionList('publishing', { refetchInterval: 30_000 });
  const now = useNow();
  const items = [
    ...(failed.data?.pages.flatMap((p) => p.items) ?? []),
    ...(publishing.data?.pages.flatMap((p) => p.items) ?? []),
  ];
  if (items.length === 0) return null;
  return (
    <section
      aria-label="Publish problems"
      className="border-destructive/40 bg-destructive/5 mb-3 rounded-lg border p-3"
    >
      <h2 className="mb-2 text-sm font-semibold">Needs a retry ({items.length})</h2>
      <ul className="flex flex-col gap-2">
        {items.map((s) => (
          <ProblemRow key={s.id} suggestion={s} now={now} selected={s.id === selectedId} />
        ))}
      </ul>
    </section>
  );
}

function ProblemRow({ suggestion: s, now, selected }: { suggestion: Suggestion; now: number; selected: boolean }) {
  const retry = useRetry();
  const canWrite = useCanWrite();
  const stuck = isStuckPublishing(s, now);
  const canRetry = s.status === 'publish_failed' || stuck;
  const reason =
    s.status === 'publish_failed'
      ? describePublishError(s.publishError)
      : stuck
        ? `Publishing stopped ${timeAgo(s.updatedAt, now)} and didn't finish. Retry resumes it.`
        : 'Publishing now…';
  return (
    <li className={cn('rounded-md bg-background p-2 text-sm', selected && 'ring-primary ring-2')}>
      <Link to={`/suggestions/${s.id}`} className="font-medium hover:underline">
        {summarize(s).description}
      </Link>
      <p className="text-muted-foreground mt-1 text-xs">{reason}</p>
      {canRetry ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          disabled={!canWrite || retry.isPending}
          onClick={() => {
            retry.mutate(
              { id: s.id, version: s.version },
              { onSuccess: announcePublishResult, onError: (e) => toast.error(describeError(e)) },
            );
          }}
        >
          {retry.isPending ? 'Retrying…' : 'Retry'}
        </Button>
      ) : null}
    </li>
  );
}
