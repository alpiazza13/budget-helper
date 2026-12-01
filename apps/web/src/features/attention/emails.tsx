/**
 * Stored emails without a suggestion to review: one row in a list, and the open email with its viewer and Dismiss
 * (Needs attention and History, Stage 7b). Every email must be seen by the owner (owner rule, Stage 7b), so an email
 * leaves Needs attention only by Dismiss, or by "Add to budget" (item 5 before Stage 8), which makes it a suggestion.
 */
import { aiFailureCause, type GaveUpStep, type NoSuggestion, type SourceEmail } from '@budget-helper/contracts';
import { useState } from 'react';
import { Link } from 'react-router';
import { isApiError } from '../../api/client';
import { describeError } from '../../api/messages';
import { useAddFromEmail, useDismiss, useEmail, useGmailAccount, useResolveAction } from '../../api/queries';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { timeAgo } from '../../format';
import { capitalize, resolveEffect } from '../../lib/resolve-copy';
import { useNow } from '../../lib/use-now';
import { cn } from '../../lib/utils';
import { useCanWrite } from '../auth/me-context';
import { EmailViewer } from '../email-viewer/EmailViewer';

const PARSER_LABEL: Record<string, string> = {
  venmo: 'Venmo',
  'wellsfargo-card': 'Wells Fargo card',
  'bofa-card': 'Bank of America card',
  'target-card-forwarded': 'Target card',
  'calcio-update': 'Calcio update',
};

const GAVE_UP_STEP: Record<GaveUpStep, string> = {
  fetch: 'it couldn’t be fetched from Gmail',
  process: 'a storage read kept failing while it was processed',
  store: 'it couldn’t be stored',
};

/**
 * Opens one message in Gmail's web app, in the budget inbox's account however the browser's accounts are ordered
 * (owner decision Q3, item 3 before Stage 8): Google's account chooser picks the account by address, then continues to
 * `#all/<messageId>` (the `#` encoded as `%23` so it survives the hop). Checked by hand by the owner: Gmail ignores
 * `authuser=` and an address in `/mail/u/<address>/`, and the `/u/<N>/` numbers depend on sign-in order.
 */
export function gmailMessageUrl(messageId: string, account: string): string {
  return (
    `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(account)}` +
    `&continue=https://mail.google.com/mail/%23all/${encodeURIComponent(messageId)}`
  );
}

/** The reason sync recorded for an unparsed email (`noSuggestion`, item 7 before Stage 8), as a sentence. */
function noSuggestionWhy(n: NoSuggestion | undefined): string | undefined {
  switch (n?.reason) {
    case undefined:
      return undefined;
    case 'not_budget':
      return 'The AI read it and found nothing for the budget.';
    case 'ai_off':
      return 'The AI is off (SUGGESTER=off or fake), so it wasn’t read.';
    case 'account_security':
      return 'It looks like account-security mail (a sign-in alert or a code), so it was never sent to the AI.';
    case 'ai_limit':
      return 'The AI call limit was reached, so it wasn’t read.';
    case 'ai_failed':
      return `The AI couldn’t read it: ${aiFailureCause(n.aiCode)}.`;
    case 'processing_error':
      return 'Something went wrong while processing it.';
  }
}

/** Why this email has no suggestion, in plain words (the stored email keeps only its parser, not a reason code). */
export function whyNoSuggestion(e: SourceEmail): string {
  if (e.disposition === 'unreadable') {
    const why =
      e.gaveUp === undefined ? 'it kept failing' : `${GAVE_UP_STEP[e.gaveUp.step]} (${String(e.gaveUp.runs)} tries)`;
    return `Sync couldn’t read this message: ${why}, so it gave up on it. The app has no copy of it; open it in Gmail.`;
  }
  const parser = e.parserId === undefined ? undefined : (PARSER_LABEL[e.parserId] ?? e.parserId);
  if (e.disposition === 'ignored') {
    return parser === 'Venmo'
      ? 'Ignored by the app: a Venmo request or monthly statement, not a payment.'
      : `Ignored by the app${parser === undefined ? '' : ` (${parser})`}.`;
  }
  if (e.disposition === 'unparsed') {
    const start =
      parser === undefined ? 'Not recognized.' : `From a known sender (${parser}), but its format wasn’t recognized.`;
    const why = noSuggestionWhy(e.noSuggestion);
    if (why !== undefined) return `${start} ${why}`;
    // Emails stored before the reason was recorded (item 7 before Stage 8).
    return parser === undefined
      ? 'Not recognized. The AI found nothing for the budget, or wasn’t asked (account-security mail, the daily ' +
          'AI limit, or the AI unavailable).'
      : start;
  }
  return 'Has suggestions: approve or reject them in the inbox.';
}

/** The list and pane title: a placeholder has no subject (it was never read). */
function title(e: SourceEmail): string {
  if (e.disposition === 'unreadable') return `Message ${e.messageId}`;
  return e.subject || '(no subject)';
}

export function EmailRow({ email: e, to, selected }: { email: SourceEmail; to: string; selected: boolean }) {
  const now = useNow();
  return (
    <Link
      to={to}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'hover:bg-accent block rounded-lg border p-3 text-sm transition-colors',
        selected && 'border-primary bg-accent',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{title(e)}</span>
        <span className="text-muted-foreground shrink-0 text-xs">{timeAgo(e.internalDate, now)}</span>
      </div>
      <div className="text-muted-foreground mt-1 truncate text-xs">
        {e.disposition === 'unreadable'
          ? e.gaveUp === undefined
            ? 'Sync gave up on it'
            : `Sync gave up ${timeAgo(e.gaveUp.at, now)}: ${GAVE_UP_STEP[e.gaveUp.step]}`
          : e.from}
      </div>
      {e.dismissedAt === undefined ? null : (
        <div className="text-muted-foreground mt-1 text-xs">Dismissed {timeAgo(e.dismissedAt, now)}</div>
      )}
    </Link>
  );
}

export function EmailPane({
  messageId,
  onDismissed,
  onAdded,
}: {
  messageId: string;
  onDismissed: () => void;
  /** After "Add to budget": open the new suggestion (Needs attention keeps it in its own pane). */
  onAdded?: (suggestionId: string) => void;
}) {
  const detail = useEmail(messageId);
  const now = useNow();
  if (detail.isPending) return <p className="text-muted-foreground p-4 text-sm">Loading…</p>;
  if (detail.isError) {
    return (
      <p className="text-destructive p-4 text-sm">
        {isApiError(detail.error, 'not_found') ? 'This email was not found.' : describeError(detail.error)}
      </p>
    );
  }
  const { email: e, suggestions } = detail.data;
  const unreadable = e.disposition === 'unreadable';
  return (
    <article className="flex flex-col gap-4 p-4" aria-label="Open email">
      <header className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">{title(e)}</h2>
        <p className="text-muted-foreground text-sm">
          {unreadable
            ? `first failed ${timeAgo(e.gaveUp?.firstFailedAt ?? e.internalDate, now)}` +
              (e.gaveUp === undefined ? '' : ` · given up ${timeAgo(e.gaveUp.at, now)}`)
            : `${e.from} · received ${timeAgo(e.internalDate, now)}`}
        </p>
        <p className="text-sm">{whyNoSuggestion(e)}</p>
        {unreadable && e.gaveUp !== undefined ? (
          <p className="text-muted-foreground font-mono text-xs break-all">{e.gaveUp.code}</p>
        ) : null}
        {unreadable ? <OpenInGmail messageId={e.messageId} /> : null}
      </header>

      {e.dismissedAt === undefined ? (
        e.disposition === 'suggested' ? null : (
          <div className="flex flex-col gap-2">
            {onAdded !== undefined && (e.disposition === 'unparsed' || e.disposition === 'ignored') ? (
              <AddToBudgetButton email={e} onAdded={onAdded} />
            ) : null}
            <DismissButton email={e} onDismissed={onDismissed} />
          </div>
        )
      ) : (
        <p className="rounded-md border p-3 text-sm">
          <Badge variant="secondary">Dismissed</Badge> {timeAgo(e.dismissedAt, now)}
          {e.dismissedBy === undefined ? '' : ` by ${e.dismissedBy}`}
          {e.resolved === undefined ? '' : e.resolved.action === 'trash' ? ' · moved to Trash' : ' · labeled processed'}
        </p>
      )}

      {suggestions.length > 0 ? (
        <ul className="text-sm">
          {suggestions.map((s) => (
            <li key={s.id}>
              <Link className="underline" to={`/suggestions/${s.id}`}>
                Open its suggestion
              </Link>{' '}
              ({s.status})
            </li>
          ))}
        </ul>
      ) : null}

      {/* A placeholder has no stored content: nothing to view (its raw parts would all be "not found"). */}
      {unreadable ? null : <EmailViewer messageId={e.messageId} />}
    </article>
  );
}

function OpenInGmail({ messageId }: { messageId: string }) {
  const account = useGmailAccount();
  if (account === undefined) return null;
  return (
    <a
      className="text-sm underline"
      href={gmailMessageUrl(messageId, account)}
      target="_blank"
      rel="noopener noreferrer"
    >
      Open in Gmail
    </a>
  );
}

/**
 * "Add to budget" (item 5 before Stage 8): an unrecognized or ignored email becomes a pending suggestion, opened in
 * this pane to fill in and approve. No confirmation: nothing happens in Gmail or the sheet until Approve or Reject.
 */
function AddToBudgetButton({ email: e, onAdded }: { email: SourceEmail; onAdded: (id: string) => void }) {
  const canWrite = useCanWrite();
  const add = useAddFromEmail(e.messageId);
  if (!canWrite) return null;
  return (
    <div>
      <Button
        disabled={add.isPending}
        onClick={() => {
          add.mutate(
            { version: e.version },
            {
              onSuccess: (s) => {
                onAdded(s.id);
              },
            },
          );
        }}
      >
        {add.isPending ? 'Adding…' : 'Add to budget'}
      </Button>
      <p className="text-muted-foreground mt-1 text-xs">
        Something for the budget? Add it, fill in the row, and approve it: the email is then done like any other.
      </p>
    </div>
  );
}

function DismissButton({ email: e, onDismissed }: { email: SourceEmail; onDismissed: () => void }) {
  const canWrite = useCanWrite();
  const dismiss = useDismiss(e.messageId);
  const resolveAction = useResolveAction();
  const [confirming, setConfirming] = useState(false);
  if (!canWrite) return null;
  return (
    <div>
      <Button
        variant="outline"
        disabled={dismiss.isPending}
        onClick={() => {
          setConfirming(true);
        }}
      >
        {dismiss.isPending ? 'Dismissing…' : 'Dismiss'}
      </Button>
      <p className="text-muted-foreground mt-1 text-xs">
        {e.disposition === 'unreadable'
          ? 'Open it in Gmail. Something for the budget? Type the row into the sheet, then dismiss it.'
          : 'Nothing for the budget? Dismiss it.'}
      </p>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Dismiss this email?</DialogTitle>
            <DialogDescription>
              {capitalize(resolveEffect(resolveAction))}, and it leaves Needs attention.{' '}
              {e.disposition === 'unreadable'
                ? // A placeholder: the app never had a copy, so nothing stays viewable here (from review).
                  'The app has no copy of this message: History lists it, but only Gmail has its content' +
                  (resolveAction === 'trash' ? ', and Gmail deletes it for good 30 days after it is trashed.' : '.')
                : 'It stays viewable under History → Dismissed emails.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setConfirming(false);
              }}
            >
              Keep it
            </Button>
            <Button
              onClick={() => {
                setConfirming(false);
                dismiss.mutate({ version: e.version }, { onSuccess: onDismissed });
              }}
            >
              Dismiss
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
