/**
 * Needs attention (ARCHITECTURE §7, Stage 7b): everything the app couldn't turn into a suggestion, so the owner
 * sees every email (owner rule): publishes needing a retry, unparsed emails, and emails the app ignored (Venmo
 * requests, statements). Emails stay here until dismissed.
 */
import type { EmailDisposition, SourceEmail } from '@budget-helper/contracts';
import { useNavigate, useParams } from 'react-router';
import { describeError } from '../../api/messages';
import { useEmailList, useSuggestionList } from '../../api/queries';
import { SplitView } from '../../components/SplitView';
import { Button } from '../../components/ui/button';
import { PublishProblems } from '../inbox/PublishProblems';
import { EmailPane, EmailRow } from './emails';

const REFRESH_MS = 60_000;

const SECTIONS: { disposition: EmailDisposition; title: string; empty: string }[] = [
  { disposition: 'unparsed', title: 'Not recognized', empty: 'No unrecognized emails.' },
  { disposition: 'ignored', title: 'Ignored by the app', empty: 'No ignored emails.' },
];

export function AttentionPage() {
  const { messageId } = useParams();
  const navigate = useNavigate();
  const unparsed = useEmailList('unparsed', false, { refetchInterval: REFRESH_MS });
  const ignored = useEmailList('ignored', false, { refetchInterval: REFRESH_MS });
  const all = [...flat(unparsed.data), ...flat(ignored.data)];

  // After a dismiss: the next email down, else the one above, else the empty screen.
  const at = all.findIndex((e) => e.messageId === messageId);
  const next = at === -1 ? undefined : (all[at + 1] ?? all[at - 1]);

  return (
    <SplitView
      listLabel="Needs attention"
      detailLabel="Email"
      back={{ to: '/attention', label: 'Needs attention' }}
      list={
        <>
          <PublishProblems selectedId={undefined} />
          {SECTIONS.map((sec) => (
            <EmailSection
              key={sec.disposition}
              title={sec.title}
              empty={sec.empty}
              query={sec.disposition === 'unparsed' ? unparsed : ignored}
              selected={messageId}
            />
          ))}
        </>
      }
      detail={
        messageId === undefined ? undefined : (
          <EmailPane
            key={messageId}
            messageId={messageId}
            onDismissed={() => {
              void navigate(next === undefined ? '/attention' : `/attention/emails/${next.messageId}`);
            }}
          />
        )
      }
    />
  );
}

type EmailListQuery = ReturnType<typeof useEmailList>;

function flat(data: EmailListQuery['data']): SourceEmail[] {
  return data?.pages.flatMap((p) => p.items) ?? [];
}

function EmailSection({
  title,
  empty,
  query,
  selected,
}: {
  title: string;
  empty: string;
  query: EmailListQuery;
  selected: string | undefined;
}) {
  const items = flat(query.data);
  return (
    <section aria-label={title} className="mb-4">
      <h2 className="mb-2 flex items-baseline gap-2 text-sm font-semibold">
        {title}{' '}
        <span className="text-muted-foreground font-normal">
          {query.isSuccess ? `${items.length}${query.hasNextPage ? '+' : ''}` : ''}
        </span>
      </h2>
      {query.isPending ? <p className="text-muted-foreground text-sm">Loading…</p> : null}
      {query.isError ? <p className="text-destructive text-sm">{describeError(query.error)}</p> : null}
      {query.isSuccess && items.length === 0 && !query.hasNextPage ? (
        <p className="text-muted-foreground text-sm">{empty}</p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {items.map((e) => (
          <li key={e.messageId}>
            <EmailRow email={e} to={`/attention/emails/${e.messageId}`} selected={e.messageId === selected} />
          </li>
        ))}
      </ul>
      {query.hasNextPage ? (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 w-full"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          Load more
        </Button>
      ) : null}
    </section>
  );
}

/** For the nav: how many things are waiting here ("50+" style when a list has more pages). */
export function useAttentionCount(): string | undefined {
  const unparsed = useEmailList('unparsed', false, { refetchInterval: REFRESH_MS });
  const ignored = useEmailList('ignored', false, { refetchInterval: REFRESH_MS });
  const failed = useSuggestionList('publish_failed', { refetchInterval: REFRESH_MS });
  const publishing = useSuggestionList('publishing', { refetchInterval: 30_000 });
  const lists = [unparsed, ignored, failed, publishing];
  if (!lists.every((q) => q.isSuccess)) return undefined;
  const n = lists.reduce((sum, q) => sum + q.data.pages.reduce((s, p) => s + p.items.length, 0), 0);
  return `${n}${lists.some((q) => q.hasNextPage) ? '+' : ''}`;
}
