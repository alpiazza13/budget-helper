/**
 * Inbox (ARCHITECTURE §7): pending suggestions on the left, the open one on the right (`/suggestions/:id`).
 * Laptop first (owner decision D1, Stage 7a): both panes side by side from the `md` width (768 px) up; below it,
 * the list and the open suggestion are separate screens with a back link.
 * `?ask=partner` shows only the suggestions flagged "Ask partner" (item 4 before Stage 8): the chip above the list
 * toggles it, and it is kept while moving between suggestions, so the partner can bookmark it (owner decision D6).
 */
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/messages';
import { useAskPartnerList, usePartnerReviewLabel, useSuggestionList } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import { SuggestionPane } from '../suggestion-editor/SuggestionPane';
import { AiIssueBanner } from '../sync/AiIssueBanner';
import { PublishProblems } from './PublishProblems';
import { SuggestionCard } from './SuggestionCard';

export function InboxPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const askOnly = params.get('ask') === 'partner';
  const search = askOnly ? '?ask=partner' : '';
  const partnerLabel = usePartnerReviewLabel();

  const pending = useSuggestionList('pending', { refetchInterval: 60_000 });
  const asked = useAskPartnerList({ refetchInterval: 60_000 });
  const list = askOnly ? asked : pending;
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const askedCount = asked.data?.pages.flatMap((p) => p.items).length;

  // Where to go after the open suggestion is approved, rejected or handed back: the next one down, else the one above.
  const at = items.findIndex((s) => s.id === id);
  const next = at === -1 ? items[0] : (items[at + 1] ?? items[at - 1]);
  const nextId = next?.id === id ? undefined : next?.id;

  return (
    <div className="grid h-full md:grid-cols-[minmax(20rem,26rem)_1fr]">
      <section
        aria-label="Pending suggestions"
        className={cn('min-h-0 overflow-y-auto border-r p-3', id !== undefined && 'hidden md:block')}
      >
        <AiIssueBanner />
        <PublishProblems selectedId={id} />
        <h2 className="mb-2 flex items-baseline gap-2 text-sm font-semibold">
          Inbox{' '}
          <span className="text-muted-foreground font-normal">{pending.isSuccess ? pendingCount(pending) : ''}</span>
        </h2>
        <div className="mb-2">
          {/* A filter toggle, not a link: the URL keeps it (`?ask=partner`), so it can be bookmarked. */}
          <button
            type="button"
            aria-pressed={askOnly}
            className={cn(
              'inline-flex items-center rounded-full border px-3 py-1 text-xs transition-colors',
              askOnly ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-accent',
            )}
            onClick={() => {
              const path = id === undefined ? '/' : `/suggestions/${id}`;
              void navigate(askOnly ? path : `${path}?ask=partner`);
            }}
          >
            {partnerLabel} ({askedCount === undefined ? '…' : asked.hasNextPage ? `${askedCount}+` : askedCount})
          </button>
        </div>
        {list.isPending ? <p className="text-muted-foreground text-sm">Loading…</p> : null}
        {list.isError ? <p className="text-destructive text-sm">{describeError(list.error)}</p> : null}
        {list.isSuccess && items.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {askOnly ? 'Nothing flagged right now.' : 'Nothing to review. “Sync now” checks the inbox.'}
          </p>
        ) : null}
        <ul className="flex flex-col gap-2">
          {items.map((s) => (
            <li key={s.id}>
              <SuggestionCard suggestion={s} selected={s.id === id} to={`/suggestions/${s.id}${search}`} />
            </li>
          ))}
        </ul>
        {list.hasNextPage ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 w-full"
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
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
            <Link to={`/${search}`} className="text-muted-foreground block px-4 pt-3 text-sm hover:underline md:hidden">
              ← Inbox
            </Link>
            <SuggestionPane
              key={id}
              id={id}
              onResolved={() => {
                void navigate(nextId === undefined ? `/${search}` : `/suggestions/${nextId}${search}`);
              }}
            />
          </>
        )}
      </section>
    </div>
  );
}

function pendingCount(q: ReturnType<typeof useSuggestionList>): number {
  return q.data?.pages.flatMap((p) => p.items).length ?? 0;
}
