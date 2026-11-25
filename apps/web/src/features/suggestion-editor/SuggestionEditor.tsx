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
import { useState } from 'react';
import { toast } from 'sonner';
import { describeError } from '../../api/messages';
import { useApprove, useEdit, useReject, useRetry, useTabsMeta } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { useNow } from '../../lib/use-now';
import { useCanWrite } from '../auth/me-context';
import { CandidatePicker } from './CandidatePicker';
import { checkForm, fromOperation, isDirty, newAppendDraft, type OpDraft } from './form-model';
import { OperationFields } from './OperationFields';
import { announcePublishResult, isStuckPublishing } from './publish-result';
import { RejectDialog } from './RejectDialog';

interface Props {
  suggestion: Suggestion;
  /** Called after an approve that published, or a reject: the pane moves on to the next suggestion. */
  onResolved: () => void;
}

export function SuggestionEditor({ suggestion: s, onResolved }: Props) {
  const tabs = useTabsMeta();
  const canWrite = useCanWrite();
  const now = useNow();
  const [initial] = useState<OpDraft[]>(() => s.operations.map(fromOperation));
  const [drafts, setDrafts] = useState<OpDraft[]>(initial);
  const [rejecting, setRejecting] = useState(false);
  const approve = useApprove();
  const edit = useEdit();
  const reject = useReject();
  const retry = useRetry();

  const pending = s.status === 'pending';
  const failed = s.status === 'publish_failed';
  const stuck = isStuckPublishing(s, now);
  const busy = approve.isPending || edit.isPending || reject.isPending || retry.isPending;
  const dirty = isDirty(initial, drafts);
  const check = checkForm(drafts, tabs.data?.tabs);
  const blockers = tabs.data ? check.blockers : ['Loading the category and method lists…'];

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

  const onApprove = () => {
    approve.mutate(
      { id: s.id, version: s.version, ...(dirty && check.operations ? { operations: check.operations } : {}) },
      {
        onSuccess: (out) => {
          announcePublishResult(out);
          if (out.status === 'published') onResolved();
        },
        onError: (e) => toast.error(describeError(e)),
      },
    );
  };
  const onSave = () => {
    if (!check.operations) return;
    edit.mutate(
      { id: s.id, version: s.version, operations: check.operations },
      { onSuccess: () => toast.success('Saved.'), onError: (e) => toast.error(describeError(e)) },
    );
  };
  const onRetry = () => {
    retry.mutate(
      { id: s.id, version: s.version },
      {
        onSuccess: (out) => {
          announcePublishResult(out);
          if (out.status === 'published') onResolved();
        },
        onError: (e) => toast.error(describeError(e)),
      },
    );
  };
  const onReject = (note: string) => {
    reject.mutate(
      { id: s.id, version: s.version, note },
      {
        onSuccess: () => {
          setRejecting(false);
          toast.success('Rejected.');
          onResolved();
        },
        onError: (e) => {
          setRejecting(false);
          toast.error(describeError(e));
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {drafts.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-sm">
          <p>
            {s.draft
              ? 'The AI could only fill part of this row. Complete it to approve.'
              : 'Nothing was proposed (for example an unknown card). Add the row by hand, or reject.'}
          </p>
          {pending && canWrite ? (
            <Button
              size="sm"
              variant="outline"
              className="mt-3"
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
        <div key={i}>
          <OperationFields
            index={i}
            draft={d}
            errors={check.errors[i] ?? {}}
            tabs={tabs.data?.tabs}
            disabled={!pending || !canWrite || busy}
            onChange={(next) => {
              setDrafts((all) => all.map((x, j) => (j === i ? next : x)));
            }}
          />
          {d.type === 'adjust' && i < s.operations.length ? (
            <CandidatePicker suggestion={s} opIndex={i} disabledReason={pickDisabledReason(i)} />
          ) : null}
        </div>
      ))}

      {pending && canWrite ? (
        <div className="flex flex-col gap-2">
          {blockers.length > 0 ? (
            <ul className="text-muted-foreground text-xs" aria-label="Why it can't be approved yet">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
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
                  }}
                >
                  Discard changes
                </Button>
              </>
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

      <RejectDialog open={rejecting} onOpenChange={setRejecting} onConfirm={onReject} busy={reject.isPending} />
    </div>
  );
}
