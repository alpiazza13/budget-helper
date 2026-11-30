/** The open suggestion: what it is, its warnings and source email(s), then the editor (ARCHITECTURE §7). */
import { useNavigate } from 'react-router';
import { isApiError } from '../../api/client';
import { describeError, describePublishError } from '../../api/messages';
import { useSuggestion } from '../../api/queries';
import { Badge } from '../../components/ui/badge';
import { KIND_LABEL, timeAgo, WARNING_LABEL } from '../../format';
import { useNow } from '../../lib/use-now';
import { isStuckPublishing, writtenRows } from '../../lib/publish-result';
import { SourceEmails } from '../email-viewer/SourceEmails';
import { InteractionLog } from '../history/InteractionLog';
import { SuggestionEditor } from './SuggestionEditor';

const STATUS_LABEL = {
  pending: 'Pending',
  publishing: 'Publishing',
  published: 'Published',
  publish_failed: 'Publish failed',
  rejected: 'Rejected',
} as const;

export function SuggestionPane({
  id,
  nextId,
  onResolved,
}: {
  id: string;
  /** The inbox: open this one after an approve or reject (`undefined`: back to the list). */
  nextId?: string | undefined;
  /** Replaces the inbox's move-on (Needs attention, after "Add to budget"). */
  onResolved?: () => void;
}) {
  const detail = useSuggestion(id);
  const navigate = useNavigate();
  const now = useNow();

  if (detail.isPending) return <p className="text-muted-foreground p-4 text-sm">Loading…</p>;
  if (detail.isError) {
    return (
      <p className="text-destructive p-4 text-sm">
        {isApiError(detail.error, 'not_found') ? 'This suggestion was not found.' : describeError(detail.error)}
      </p>
    );
  }
  const { suggestion: s, emails, missingMessageIds } = detail.data;

  return (
    <article className="flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-sm" aria-label="Open suggestion">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{KIND_LABEL[s.kind]}</h2>
        <Badge variant={s.status === 'publish_failed' ? 'destructive' : 'secondary'}>{STATUS_LABEL[s.status]}</Badge>
        <span className="text-muted-foreground text-sm">
          {Math.round(s.confidence * 100)}% confident · created {timeAgo(s.createdAt, now)}
        </span>
      </header>

      {s.status === 'publish_failed' ? (
        <p role="alert" className="border-destructive/40 bg-destructive/5 rounded-md border p-3 text-sm">
          {describePublishError(s.publishError)}
        </p>
      ) : null}
      {s.status === 'publishing' ? (
        <p className="rounded-md border p-3 text-sm">
          {isStuckPublishing(s, now)
            ? 'Publishing stopped before finishing. Retry resumes where it left off.'
            : 'Publishing now…'}
        </p>
      ) : null}
      {s.status === 'published' ? (
        <p className="rounded-md border p-3 text-sm">Published. {writtenRows(s).join(', ')}</p>
      ) : null}

      {s.warnings.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label="Warnings">
          {s.warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-2 text-sm">
              <Badge variant="warning">{WARNING_LABEL[w.code]}</Badge>
              <span className="text-muted-foreground">{w.message}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {/* A manual suggestion is filled in from its email: show it open. */}
      <SourceEmails emails={emails} missingMessageIds={missingMessageIds} defaultOpen={s.kind === 'manual'} />

      <SuggestionEditor
        key={`${s.id}:${s.version}`}
        suggestion={s}
        onResolved={
          onResolved ??
          (() => {
            void navigate(nextId === undefined ? '/' : `/suggestions/${nextId}`);
          })
        }
      />

      <InteractionLog interactions={detail.data.interactions} />
    </article>
  );
}
