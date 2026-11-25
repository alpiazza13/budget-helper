/**
 * Asks before unsaved edits are thrown away (owner request, Stage 7a walkthrough):
 * - moving to another screen in the app (another card, "← Inbox", a link in the retry strip) shows a dialog:
 *   Keep editing, or Discard changes and go;
 * - reloading or closing the tab gets the browser's own "Leave site?" prompt.
 * The app's own move after Approve with changes or Reject isn't asked about (`allowLeaving`): the edits went
 * with that request.
 */
import { useEffect, type RefObject } from 'react';
import { useBlocker } from 'react-router';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';

export function UnsavedChangesGuard({
  dirty,
  writing,
  allowLeaving,
  description = 'This suggestion has edits that aren’t saved. Save changes keeps them without publishing.',
}: {
  dirty: boolean;
  /** A write is in flight: the edits are already on their way (an Approve with changes can't be "discarded"). */
  writing: boolean;
  allowLeaving: RefObject<boolean>;
  /** What will be lost (the Rules screen says so for its text). */
  description?: string;
}) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && !writing && !allowLeaving.current && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older Chromium and Safari show the prompt only when returnValue is set too.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [dirty]);

  const open = blocker.state === 'blocked';
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && blocker.state === 'blocked') blocker.reset();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Discard your changes?</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              if (blocker.state === 'blocked') blocker.reset();
            }}
          >
            Keep editing
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (blocker.state === 'blocked') blocker.proceed();
            }}
          >
            Discard changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
