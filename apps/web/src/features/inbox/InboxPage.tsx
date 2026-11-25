/**
 * Inbox (ARCHITECTURE §7): pending suggestions on the left, the open one on the right (`/suggestions/:id`).
 * Laptop first (owner decision D1, Stage 7a): both panes side by side from the `md` width (768 px) up; below it,
 * the list and the open suggestion are separate screens with a back link.
 */
import { Link, useParams } from 'react-router';
import { describeError } from '../../api/messages';
import { useSuggestionList } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { SuggestionPane } from '../suggestion-editor/SuggestionPane';
import { PublishProblems } from './PublishProblems';
import { SuggestionCard } from './SuggestionCard';

export function InboxPage() {
  const { id } = useParams();
  const pending = useSuggestionList('pending', { refetchInterval: 60_000 });
  const items = pending.data?.pages.flatMap((p) => p.items) ?? [];

  // Where to go after the open suggestion is approved or rejected: the next one down, else the one above.
  const at = items.findIndex((s) => s.id === id);
  const next = at === -1 ? items[0] : (items[at + 1] ?? items[at - 1]);

  return (
    <div className="grid h-full md:grid-cols-[minmax(20rem,26rem)_1fr]">
      <section
        aria-label="Pending suggestions"
        className={cn('min-h-0 overflow-y-auto border-r p-3', id !== undefined && 'hidden md:block')}
      >
        <PublishProblems selectedId={id} />
        <h2 className="mb-2 flex items-baseline gap-2 text-sm font-semibold">
          Inbox <span className="text-muted-foreground font-normal">{pending.isSuccess ? items.length : ''}</span>
        </h2>
        {pending.isPending ? <p className="text-muted-foreground text-sm">Loading…</p> : null}
        {pending.isError ? <p className="text-destructive text-sm">{describeError(pending.error)}</p> : null}
        {pending.isSuccess && items.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing to review. “Sync now” checks the inbox.</p>
        ) : null}
        <ul className="flex flex-col gap-2">
          {items.map((s) => (
            <li key={s.id}>
              <SuggestionCard suggestion={s} selected={s.id === id} />
            </li>
          ))}
        </ul>
        {pending.hasNextPage ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 w-full"
            disabled={pending.isFetchingNextPage}
            onClick={() => void pending.fetchNextPage()}
          >
            Load more
          </Button>
        ) : null}
      </section>
      <section aria-label="Suggestion" className={cn('min-h-0 overflow-y-auto', id === undefined && 'hidden md:block')}>
        {id === undefined ? (
          <p className="text-muted-foreground p-6 text-sm">Pick a suggestion on the left.</p>
        ) : (
          <>
            <Link to="/" className="text-muted-foreground block px-4 pt-3 text-sm hover:underline md:hidden">
              ← Inbox
            </Link>
            <SuggestionPane key={id} id={id} nextId={next?.id === id ? undefined : next?.id} />
          </>
        )}
      </section>
    </div>
  );
}
