/** A suggestion's audit log (F8): who did what and when, the reject note, and what an edit changed. */
import type { Interaction, InteractionAction } from '@budget-helper/contracts';
import { useTabLabels } from '../../api/queries';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';
import { changes } from './diff';

const ACTION_LABEL: Record<InteractionAction, string> = {
  edit: 'Edited',
  approve: 'Approved',
  reject: 'Rejected',
  retry: 'Retried',
  dismiss: 'Dismissed',
  create: 'Added from email',
  // Generic on purpose: the log reads the same whatever PARTNER_REVIEW_LABEL says now (item 4).
  ask_partner: 'Flagged for review',
  answer_partner: 'Review submitted',
};

const NOTE_LABEL: Partial<Record<InteractionAction, string>> = {
  ask_partner: 'Question',
  answer_partner: 'Reply',
};

export function InteractionLog({ interactions }: { interactions: Interaction[] }) {
  const now = useNow();
  const labels = useTabLabels();
  if (interactions.length === 0) return null;
  const ordered = [...interactions].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return (
    <section aria-label="History of this suggestion" className="flex flex-col gap-2 text-sm">
      <h3 className="font-semibold">History</h3>
      <ol className="flex flex-col gap-2">
        {ordered.map((i) => {
          const lines = changes(i.before, i.after, labels);
          return (
            <li key={i.id} className="rounded-md border p-2">
              <p>
                <span className="font-medium">{ACTION_LABEL[i.action]}</span>{' '}
                <span className="text-muted-foreground">
                  by {i.userEmail} · <time dateTime={i.at}>{timeAgo(i.at, now)}</time>
                </span>
              </p>
              {i.note === undefined ? null : (
                <p className="mt-1">
                  {NOTE_LABEL[i.action] ?? 'Note'}: {i.note}
                </p>
              )}
              {lines.length > 0 ? (
                <ul className="text-muted-foreground mt-1 list-disc pl-5" aria-label="Changes">
                  {lines.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
