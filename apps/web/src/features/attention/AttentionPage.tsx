/**
 * Needs attention (ARCHITECTURE §7, Stage 7b): everything the app couldn't turn into a suggestion, so the owner
 * sees every email (owner rule): publishes needing a retry, messages sync gave up on (`unreadable` placeholders),
 * unparsed emails, and emails the app ignored (Venmo requests, statements). Emails stay here until dismissed.
 */
import type { SourceEmail, WaitingDisposition } from '@budget-helper/contracts';
import { useNavigate, useParams } from 'react-router';
import { describeError } from '../../api/messages';
import { useEmailList, useSuggestionList } from '../../api/queries';
import { SplitView } from '../../components/SplitView';
import { Button } from '../../components/ui/button';
import { isStuckPublishing } from '../../lib/publish-result';
import { useNow } from '../../lib/use-now';
import { PublishProblems } from '../inbox/PublishProblems';
import { SuggestionPane } from '../suggestion-editor/SuggestionPane';
import { AiIssueBanner } from '../sync/AiIssueBanner';
import { EmailPane, EmailRow } from './emails';

const REFRESH_MS = 60_000;

/** In screen order. "Couldn't be read" (messages sync gave up on, item 3 before Stage 8) only shows when it has some. */
const SECTIONS: { disposition: WaitingDisposition; title: string; empty: string | undefined }[] = [
  { disposition: 'unreadable', title: 'Couldn’t be read', empty: undefined },
  { disposition: 'unparsed', title: 'Not recognized', empty: 'No unrecognized emails.' },
  { disposition: 'ignored', title: 'Ignored by the app', empty: 'No ignored emails.' },
];

/** The three waiting lists, in SECTIONS order (Needs attention and its nav count). */
function useWaitingLists() {
  return {
    unreadable: useEmailList('unreadable', false, { refetchInterval: REFRESH_MS }),
    unparsed: useEmailList('unparsed', false, { refetchInterval: REFRESH_MS }),
    ignored: useEmailList('ignored', false, { refetchInterval: REFRESH_MS }),
  } satisfies Record<WaitingDisposition, unknown>;
}

export function AttentionPage() {
  const { messageId, suggestionId } = useParams();
  const navigate = useNavigate();
  const lists = useWaitingLists();
  const all = SECTIONS.flatMap((sec) => flat(lists[sec.disposition].data));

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
          <AiIssueBanner />
          <PublishProblems selectedId={undefined} />
          {SECTIONS.map((sec) => (
            <EmailSection
              key={sec.disposition}
              title={sec.title}
              empty={sec.empty}
              query={lists[sec.disposition]}
              selected={messageId}
            />
          ))}
        </>
      }
      detail={
        suggestionId !== undefined ? (
          // "Add to budget" (item 5 before Stage 8): the new suggestion is filled in here, next to its email, and
          // approving or rejecting it comes back to Needs attention.
          <SuggestionPane
            key={suggestionId}
            id={suggestionId}
            onResolved={() => {
              void navigate('/attention');
            }}
          />
        ) : messageId === undefined ? undefined : (
          <EmailPane
            key={messageId}
            messageId={messageId}
            onDismissed={() => {
              void navigate(next === undefined ? '/attention' : `/attention/emails/${next.messageId}`);
            }}
            onAdded={(id) => {
              void navigate(`/attention/suggestions/${id}`);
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
  /** `undefined`: the section is hidden while it has nothing (and no more pages). */
  empty: string | undefined;
  query: EmailListQuery;
  selected: string | undefined;
}) {
  const items = flat(query.data);
  if (empty === undefined && query.isSuccess && items.length === 0 && !query.hasNextPage) return null;
  return (
    <section aria-label={title} className="mb-4">
      <h2 className="mb-2 flex items-baseline gap-2 text-sm font-semibold">
        {title}{' '}
        <span className="text-muted-foreground font-normal">
          {query.isSuccess && items.length > 0 ? `${items.length}${query.hasNextPage ? '+' : ''}` : ''}
        </span>
      </h2>
      {query.isPending ? <p className="text-muted-foreground text-sm">Loading…</p> : null}
      {query.isError ? <p className="text-destructive text-sm">{describeError(query.error)}</p> : null}
      {query.isSuccess && items.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {query.hasNextPage ? 'None in the latest emails. Load more to look further back.' : empty}
        </p>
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

/**
 * For the nav: how many things are waiting here, `undefined` while loading or when nothing is ("50+" style when a
 * list has more pages). A `publishing` suggestion counts only once it is stuck (2 minutes, like the retry strip),
 * so an Approve in progress doesn't bump it.
 */
export function useAttentionCount(): string | undefined {
  const now = useNow();
  const { unreadable, unparsed, ignored } = useWaitingLists();
  const failed = useSuggestionList('publish_failed', { refetchInterval: REFRESH_MS });
  const publishing = useSuggestionList('publishing', { refetchInterval: 30_000 });
  const lists = [unreadable, unparsed, ignored, failed, publishing];
  if (
    !unreadable.isSuccess ||
    !unparsed.isSuccess ||
    !ignored.isSuccess ||
    !failed.isSuccess ||
    !publishing.isSuccess
  ) {
    return undefined;
  }
  const items = (q: { data: { pages: { items: unknown[] }[] } }) =>
    q.data.pages.reduce((s, p) => s + p.items.length, 0);
  const stuck = publishing.data.pages.flatMap((p) => p.items).filter((s) => isStuckPublishing(s, now)).length;
  const n = items(unreadable) + items(unparsed) + items(ignored) + items(failed) + stuck;
  const more = lists.some((q) => q.hasNextPage);
  if (n === 0) return undefined; // "0+" (only dismissed emails on the first pages) would say nothing useful
  return `${n}${more ? '+' : ''}`;
}
