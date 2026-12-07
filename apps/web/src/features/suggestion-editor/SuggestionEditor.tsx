/**
 * The open suggestion's form and actions (DESIGN §10).
 * - pending: fields are editable. "Approve" publishes, sending the edited operations if anything changed
 *   (edit-then-approve); "Save changes" stores them without publishing; "Reject" asks for an optional note.
 * - publish_failed: fields are read-only; the row of an adjust not yet written can be picked again (the way out
 *   of `row_moved`); "Retry" or "Reject".
 * - publishing: "Retry" once the 2-minute lock has expired. published / rejected: read-only.
 * Remounted (by `key`) whenever the stored version changes, so the form always starts from what the server has.
 */
import type { Suggestion } from '@budget-helper/contracts';
import { useRef, useState } from 'react';
import { describeError } from '../../api/messages';
import {
  useAnswerPartner,
  useApprove,
  useAskPartner,
  useEdit,
  usePartnerReviewLabel,
  useReject,
  useRetry,
  useTabLabels,
  useTabsMeta,
  useWriting,
} from '../../api/queries';
import { AskPartnerDialog } from './AskPartnerDialog';
import { AskPartnerBanner } from './AskPartnerBanner';
import { Button } from '../../components/ui/button';
import { useNow } from '../../lib/use-now';
import { useCanWrite } from '../auth/me-context';
import { CandidatePicker } from './CandidatePicker';
import {
  addedRowDraft,
  canRemoveRow,
  checkForm,
  countsTowardTotal,
  emailAmountCents,
  fromOperation,
  isDirty,
  newAppendDraft,
  priceBefore,
  rowsTotalCents,
  type OpDraft,
} from './form-model';
import { formatCents } from '../../format';
import { OperationFields } from './OperationFields';
import { isStuckPublishing, maybeWrittenRows, writtenRows } from '../../lib/publish-result';
import { RejectDialog } from './RejectDialog';
import { UnsavedChangesGuard } from './UnsavedChangesGuard';
import { useReportUnsavedEdits } from './unsaved-edits';

interface Props {
  suggestion: Suggestion;
  /** Called after an approve that published, or a reject: the pane moves on to the next suggestion. */
  onResolved: () => void;
}

export function SuggestionEditor({ suggestion: s, onResolved }: Props) {
  const tabs = useTabsMeta();
  const labels = useTabLabels();
  const canWrite = useCanWrite();
  const now = useNow();
  // A pending `manual` suggestion ("Add to budget") has no operations yet: it opens with its row already added
  // (prefilled from `draft`), so the form is ready to fill. That row is the starting point, not an unsaved edit.
  const [initial] = useState<OpDraft[]>(() =>
    s.kind === 'manual' && s.status === 'pending' && s.operations.length === 0
      ? [newAppendDraft(s.draft)]
      : s.operations.map(fromOperation),
  );
  const [drafts, setDrafts] = useState<OpDraft[]>(initial);
  // Rows are keyed by position; a removal shifts the rows after it, so it remounts them all (a row's own UI state,
  // such as Location's "+ New location…" text mode, must not pass to the row that takes its place).
  const [removals, setRemovals] = useState(0);
  const [rejecting, setRejecting] = useState(false);
  const approve = useApprove(s.id);
  const edit = useEdit(s.id);
  const reject = useReject(s.id);
  const retry = useRetry(s.id);
  const askPartner = useAskPartner(s.id);
  const answerPartner = useAnswerPartner(s.id);
  const partnerLabel = usePartnerReviewLabel();
  const [asking, setAsking] = useState(false);
  const [answering, setAnswering] = useState(false);

  const pending = s.status === 'pending';
  const failed = s.status === 'publish_failed';
  const stuck = isStuckPublishing(s, now);
  // Any write to this suggestion (incl. a pick-row, a Retry from the strip) blocks the others: they would race
  // on the same version, and one could publish a row the user was in the middle of changing.
  const busy = useWriting(s.id);
  const dirty = isDirty(initial, drafts);
  // For the header's Sign out: edits already being sent don't count as unsaved.
  useReportUnsavedEdits(dirty && !busy);
  const check = checkForm(drafts, tabs.data?.tabs);
  // Rows can be added and removed only where fields can be edited (issue #39).
  const editable = pending && canWrite;
  // A split (two or more rows) of an email with one amount shows its total next to the email's; never a blocker.
  const emailCents = emailAmountCents(s);
  // MFA rows don't count: they track the same money again or move it off the budget (owner decision D3, issue #40).
  const rowsToAdd = drafts.filter(countsTowardTotal).length;
  const splitTotal =
    emailCents !== undefined && rowsToAdd > 1
      ? (() => {
          const total = rowsTotalCents(drafts);
          // Amber only for a real difference that can still be changed, not while a price is being typed.
          return { total, email: emailCents, matches: !editable || total === undefined || total === emailCents };
        })()
      : undefined;
  // Never approve without the lists: the strict Category/Method check needs them.
  const blockers = tabs.data
    ? check.blockers
    : [tabs.isError ? 'The category and method lists could not be loaded.' : 'Loading the category and method lists…'];

  const opDone = (i: number) => {
    const state = s.opStatus.find((o) => o.index === i)?.state;
    return state === 'done' || state === 'writing';
  };
  const pickDisabledReason = (i: number): string | undefined => {
    if (!canWrite) return 'You can view but not change suggestions.';
    if (!pending && !failed) return 'This suggestion can no longer change.';
    if (failed && opDone(i)) return 'Already written to the sheet.';
    if (dirty) return 'Save or discard your changes before picking a row.';
    return undefined;
  };

  // Moving on after a write that carried (or discarded) the edits isn't "leaving with unsaved changes".
  const allowLeaving = useRef(false);
  const leave = () => {
    allowLeaving.current = true;
    onResolved();
  };

  // Toasts come from the mutation hooks (they survive a remount); here only what this screen does next.
  // With nothing stored (a manual suggestion's ready-made row, or "Add row"), what's on screen is always sent.
  const sendOperations = dirty || s.operations.length === 0;
  const onApprove = () => {
    approve.mutate(
      { version: s.version, ...(sendOperations && check.operations ? { operations: check.operations } : {}) },
      {
        onSuccess: (out) => {
          if (out.status === 'published') leave();
        },
      },
    );
  };
  const onSave = () => {
    if (!check.operations) return;
    edit.mutate({ version: s.version, operations: check.operations });
  };
  const onRetry = () => {
    retry.mutate(
      { version: s.version },
      {
        onSuccess: (out) => {
          if (out.status === 'published') leave();
        },
      },
    );
  };
  const onAsk = (question: string) => {
    askPartner.mutate(
      { version: s.version, question },
      {
        // Close only on success: the dialog forgets its text when closed, so a failed flag keeps it open for a retry.
        onSuccess: () => {
          setAsking(false);
        },
      },
    );
  };
  // Hand back saves unsaved edits first, so the partner never loses what they filled in.
  const answerBlocked = dirty && check.operations === undefined;
  const onAnswer = (note: string) => {
    answerPartner.mutate(
      { version: s.version, note, ...(dirty && check.operations ? { operations: check.operations } : {}) },
      {
        // A failure keeps the dialog open with the reply (it forgets its text when closed).
        onSuccess: () => {
          setAnswering(false);
          leave();
        },
      },
    );
  };
  const onReject = (note: string) => {
    reject.mutate(
      { version: s.version, note },
      {
        onSuccess: () => {
          setRejecting(false);
          leave();
        },
        onError: () => {
          setRejecting(false);
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {pending && s.askPartner ? (
        <div className="flex flex-col gap-2">
          <AskPartnerBanner flag={s.askPartner} label={partnerLabel} />
          {canWrite ? (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || answerBlocked}
                onClick={() => {
                  setAnswering(true);
                }}
              >
                Done, submit review
              </Button>
              {answerBlocked ? (
                <span className="text-muted-foreground text-xs">Fix or discard your changes first.</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {drafts.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-sm">
          <p>
            {s.kind === 'manual'
              ? 'Added from an email; no row was filled in.'
              : s.draft
                ? 'The AI could only fill part of this row. Complete it to approve.'
                : 'Nothing was proposed (for example an unknown card). Add the row by hand, or reject.'}
          </p>
          {pending && canWrite ? (
            <Button
              size="sm"
              variant="outline"
              className="mt-3"
              disabled={busy}
              onClick={() => {
                setDrafts([newAppendDraft(s.draft)]);
              }}
            >
              Add row
            </Button>
          ) : null}
        </div>
      ) : null}

      {drafts.map((d, i) => (
        <div key={`${removals}:${i}`}>
          <OperationFields
            index={i}
            draft={d}
            errors={check.errors[i] ?? {}}
            tabs={tabs.data?.tabs}
            disabled={!pending || !canWrite || busy}
            priceBefore={priceBefore(drafts, i)}
            onChange={(next) => {
              setDrafts((all) => all.map((x, j) => (j === i ? next : x)));
            }}
            {...(editable && canRemoveRow(drafts, i)
              ? {
                  onRemove: () => {
                    setDrafts((all) => all.filter((_, j) => j !== i));
                    setRemovals((n) => n + 1);
                  },
                }
              : {})}
          />
          {d.type === 'adjust' && i < s.operations.length ? (
            <CandidatePicker suggestion={s} opIndex={i} disabledReason={pickDisabledReason(i)} />
          ) : null}
        </div>
      ))}

      {drafts.length > 0 && (editable || splitTotal) ? (
        <div className="flex flex-wrap items-center gap-3">
          {editable ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setDrafts((all) => [...all, addedRowDraft(all)]);
              }}
            >
              + Add row
            </Button>
          ) : null}
          {splitTotal ? (
            <span
              className={`text-xs ${splitTotal.matches ? 'text-muted-foreground' : 'text-warning'}`}
              aria-label="Rows total"
            >
              Rows total {splitTotal.total === undefined ? '…' : formatCents(splitTotal.total)} · email amount{' '}
              {formatCents(splitTotal.email)}
            </span>
          ) : null}
        </div>
      ) : null}

      {pending && canWrite ? (
        <div className="flex flex-col gap-2">
          {blockers.length > 0 ? (
            <ul className="text-muted-foreground text-xs" aria-label="Why it can't be approved yet">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          ) : null}
          {tabs.isError ? (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-destructive">{describeError(tabs.error)}</span>
              <Button size="sm" variant="outline" disabled={tabs.isFetching} onClick={() => void tabs.refetch()}>
                Try again
              </Button>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || blockers.length > 0} onClick={onApprove}>
              {approve.isPending ? 'Publishing…' : dirty ? 'Approve with changes' : 'Approve'}
            </Button>
            {dirty ? (
              <>
                <Button variant="outline" disabled={busy || check.operations === undefined} onClick={onSave}>
                  Save changes
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setDrafts(initial);
                    setRemovals((n) => n + 1);
                  }}
                >
                  Discard changes
                </Button>
              </>
            ) : null}
            {s.askPartner === undefined ? (
              <Button
                variant="outline"
                disabled={busy || dirty}
                title={dirty ? 'Save or discard your changes first.' : undefined}
                onClick={() => {
                  setAsking(true);
                }}
              >
                {partnerLabel}
              </Button>
            ) : null}
            <Button
              variant="outline"
              className="text-destructive ml-auto"
              disabled={busy}
              onClick={() => {
                setRejecting(true);
              }}
            >
              Reject
            </Button>
          </div>
        </div>
      ) : null}

      {(failed || stuck) && canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={onRetry}>
            {retry.isPending ? 'Retrying…' : 'Retry'}
          </Button>
          {failed ? (
            <Button
              variant="outline"
              className="text-destructive ml-auto"
              disabled={busy}
              onClick={() => {
                setRejecting(true);
              }}
            >
              Reject
            </Button>
          ) : null}
        </div>
      ) : null}

      <AskPartnerDialog
        open={asking}
        onOpenChange={setAsking}
        onConfirm={onAsk}
        busy={busy}
        title={`${partnerLabel}?`}
        description="The suggestion stays pending and shows in the filtered list until its review is submitted."
        fieldLabel="Question (optional)"
        placeholder="e.g. What was this?"
        confirmLabel="Flag"
      />
      <AskPartnerDialog
        open={answering}
        onOpenChange={setAnswering}
        onConfirm={onAnswer}
        busy={busy}
        title="Submit review?"
        description={dirty ? 'Your changes are saved first. It stays pending.' : 'It stays pending.'}
        fieldLabel="Reply (optional)"
        placeholder="e.g. Coffee with a friend"
        confirmLabel="Submit review"
      />
      <UnsavedChangesGuard dirty={dirty} writing={busy} allowLeaving={allowLeaving} />
      <RejectDialog
        open={rejecting}
        onOpenChange={setRejecting}
        onConfirm={onReject}
        busy={busy}
        written={failed ? writtenRows(s, labels) : []}
        maybeWritten={failed ? maybeWrittenRows(s, labels) : []}
      />
    </div>
  );
}
