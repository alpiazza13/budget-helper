/** A suggestion's source emails, each opening the viewer in place (in the open suggestion's pane, Stage 7b). */
import type { EmailSummary } from '@budget-helper/contracts';
import { useState } from 'react';
import { Button } from '../../components/ui/button';
import { timeAgo } from '../../format';
import { useNow } from '../../lib/use-now';
import { EmailViewer } from './EmailViewer';

export function SourceEmails({
  emails,
  missingMessageIds,
  defaultOpen = false,
}: {
  emails: EmailSummary[];
  missingMessageIds: string[];
  /** Open the viewer at once (a manual suggestion, filled in from its email). */
  defaultOpen?: boolean;
}) {
  return (
    <section aria-label="Source email" className="flex flex-col gap-2 text-sm">
      {emails.map((e) => (
        <SourceEmail key={e.messageId} email={e} defaultOpen={defaultOpen} />
      ))}
      {missingMessageIds.length > 0 ? (
        <p className="text-muted-foreground">
          {missingMessageIds.length} source email(s) weren’t stored (see RUNBOOK); the suggestion still works.
        </p>
      ) : null}
    </section>
  );
}

function SourceEmail({ email: e, defaultOpen }: { email: EmailSummary; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const now = useNow();
  return (
    <div className="rounded-md border p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground min-w-0 flex-1">
          <span className="text-foreground">{e.subject || '(no subject)'}</span> · {e.from} · received{' '}
          {timeAgo(e.internalDate, now)}
        </span>
        <Button
          variant="outline"
          size="sm"
          aria-expanded={open}
          onClick={() => {
            setOpen((o) => !o);
          }}
        >
          {open ? 'Hide email' : 'Show email'}
        </Button>
      </div>
      {open ? (
        <div className="mt-2">
          <EmailViewer messageId={e.messageId} />
        </div>
      ) : null}
    </div>
  );
}
