/**
 * History (ARCHITECTURE §7, Stage 7b): published and rejected suggestions with their interaction log, and the
 * emails dismissed from Needs attention. Read-only: the open suggestion uses the same pane as the inbox, whose
 * editor is read-only for these statuses.
 */
import type { Suggestion } from '@budget-helper/contracts';
import type { ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/messages';
import { useEmailList, useSuggestionList } from '../../api/queries';
import { SplitView } from '../../components/SplitView';
import { Button } from '../../components/ui/button';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';
import { cn } from '../../lib/utils';
import { EmailPane, EmailRow } from '../attention/emails';
import { SuggestionCard } from '../inbox/SuggestionCard';
import { SuggestionPane } from '../suggestion-editor/SuggestionPane';

const VIEWS = [
  { key: 'published', label: 'Published' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'dismissed', label: 'Dismissed emails' },
] as const;
type View = (typeof VIEWS)[number]['key'];

const viewOf = (raw: string | null): View => VIEWS.find((v) => v.key === raw)?.key ?? 'published';

export function HistoryPage() {
  const { id, messageId } = useParams();
  const [params] = useSearchParams();
  const view = viewOf(params.get('show'));
  const query = `?show=${view}`;

  return (
    <SplitView
      listLabel="History"
      detailLabel="History item"
      back={{ to: `/history${query}`, label: 'History' }}
      list={
        <>
          <nav aria-label="History views" className="mb-3 flex flex-wrap gap-1">
            {VIEWS.map((v) => (
              <Link
                key={v.key}
                to={`/history?show=${v.key}`}
                aria-current={v.key === view ? 'page' : undefined}
                className={cn(
                  'rounded-md px-2 py-1 text-sm',
                  v.key === view ? 'bg-accent font-medium' : 'text-muted-foreground hover:bg-accent',
                )}
              >
                {v.label}
              </Link>
            ))}
          </nav>
          {view === 'dismissed' ? (
            <DismissedList selected={messageId} query={query} />
          ) : (
            <SuggestionList status={view} selected={id} query={query} />
          )}
        </>
      }
      detail={
        id !== undefined ? (
          <SuggestionPane key={id} id={id} nextId={undefined} />
        ) : messageId !== undefined ? (
          <EmailPane key={messageId} messageId={messageId} onDismissed={() => undefined} />
        ) : undefined
      }
    />
  );
}

function SuggestionList({
  status,
  selected,
  query,
}: {
  status: 'published' | 'rejected';
  selected: string | undefined;
  query: string;
}) {
  const list = useSuggestionList(status);
  const now = useNow();
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const when = (s: Suggestion) =>
    status === 'published'
      ? `Published ${timeAgo(s.publishedAt ?? s.updatedAt, now)}`
      : `Rejected ${timeAgo(s.updatedAt, now)}`;
  return (
    <Listing
      isPending={list.isPending}
      error={list.isError ? list.error : undefined}
      empty={items.length === 0 ? `Nothing ${status} yet.` : undefined}
      more={list.hasNextPage ? { busy: list.isFetchingNextPage, load: () => void list.fetchNextPage() } : undefined}
    >
      {items.map((s) => (
        <li key={s.id}>
          <SuggestionCard
            suggestion={s}
            selected={s.id === selected}
            to={`/history/${s.id}${query}`}
            footer={when(s)}
          />
        </li>
      ))}
    </Listing>
  );
}

function DismissedList({ selected, query }: { selected: string | undefined; query: string }) {
  const unreadable = useEmailList('unreadable', true);
  const unparsed = useEmailList('unparsed', true);
  const ignored = useEmailList('ignored', true);
  return (
    <>
      {[
        { title: 'Couldn’t be read', q: unreadable },
        { title: 'Not recognized', q: unparsed },
        { title: 'Ignored by the app', q: ignored },
      ].map(({ title, q }) => {
        const items = q.data?.pages.flatMap((p) => p.items) ?? [];
        return (
          <section key={title} aria-label={title} className="mb-4">
            <h2 className="mb-2 text-sm font-semibold">{title}</h2>
            <Listing
              isPending={q.isPending}
              error={q.isError ? q.error : undefined}
              empty={items.length === 0 && !q.hasNextPage ? 'None dismissed.' : undefined}
              more={q.hasNextPage ? { busy: q.isFetchingNextPage, load: () => void q.fetchNextPage() } : undefined}
            >
              {items.map((e) => (
                <li key={e.messageId}>
                  <EmailRow
                    email={e}
                    to={`/history/emails/${e.messageId}${query}`}
                    selected={e.messageId === selected}
                  />
                </li>
              ))}
            </Listing>
          </section>
        );
      })}
    </>
  );
}

function Listing({
  isPending,
  error,
  empty,
  more,
  children,
}: {
  isPending: boolean;
  error: unknown;
  empty: string | undefined;
  more: { busy: boolean; load: () => void } | undefined;
  children: ReactNode;
}) {
  if (isPending) return <p className="text-muted-foreground text-sm">Loading…</p>;
  if (error !== undefined) return <p className="text-destructive text-sm">{describeError(error)}</p>;
  return (
    <>
      {empty === undefined ? null : <p className="text-muted-foreground text-sm">{empty}</p>}
      <ul className="flex flex-col gap-2">{children}</ul>
      {more === undefined ? null : (
        <Button variant="ghost" size="sm" className="mt-2 w-full" disabled={more.busy} onClick={more.load}>
          Load more
        </Button>
      )}
    </>
  );
}
