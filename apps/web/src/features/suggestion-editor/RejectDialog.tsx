import { useState } from 'react';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Label } from '../../components/ui/label';
import { Textarea } from '../../components/ui/textarea';
import { useResolveAction } from '../../api/queries';
import { resolveEffect } from '../../lib/resolve-copy';

/**
 * Reject with an optional note (kept in the suggestion's history). Rejecting a failed publish doesn't undo what it
 * already wrote, so the dialog names those rows instead of saying nothing was written.
 */
export function RejectDialog({
  open,
  onOpenChange,
  onConfirm,
  busy,
  written,
  maybeWritten,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (note: string) => void;
  busy: boolean;
  /** Rows this suggestion already wrote (`done`). */
  written: readonly string[];
  /** Rows a stopped publish was writing (`writing`): maybe in the sheet. */
  maybeWritten: readonly string[];
}) {
  const [note, setNote] = useState('');
  const resolveAction = useResolveAction();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reject this suggestion?</DialogTitle>
          <DialogDescription>
            {written.length === 0 && maybeWritten.length === 0
              ? 'Nothing is written to the sheet.'
              : 'Rejecting writes nothing more to the sheet.'}{' '}
            Once everything from its email is resolved, {resolveEffect(resolveAction)}.
          </DialogDescription>
        </DialogHeader>
        {written.length > 0 || maybeWritten.length > 0 ? (
          <div role="alert" className="border-warning/40 bg-warning/10 rounded-md border p-3 text-sm">
            {written.length > 0 ? (
              <p>Already written, and staying in the sheet: {written.join(', ')}. Remove by hand if needed.</p>
            ) : null}
            {maybeWritten.length > 0 ? (
              <p>Was being written when the publish stopped (check the sheet): {maybeWritten.join(', ')}.</p>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="reject-note">Note (optional)</Label>
          <Textarea
            id="reject-note"
            maxLength={2000}
            placeholder="e.g. entered by hand"
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => {
              onConfirm(note);
            }}
          >
            Reject
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
