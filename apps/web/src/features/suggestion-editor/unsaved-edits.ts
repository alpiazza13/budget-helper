/**
 * Whether the open suggestion has unsaved edits that leaving would throw away, shared with the header so Sign out
 * can ask first (owner request, Stage 7a walkthrough). Sign out doesn't navigate, so `useBlocker` can't see it.
 * The editor reports `dirty && !writing`: edits already on their way to the server aren't "unsaved".
 */
import { createContext, useContext, useEffect } from 'react';

export interface UnsavedEdits {
  hasUnsavedEdits: boolean;
  setHasUnsavedEdits: (v: boolean) => void;
}

export const UnsavedEditsContext = createContext<UnsavedEdits>({
  hasUnsavedEdits: false,
  setHasUnsavedEdits: () => undefined,
});

/** For the editor: report unsaved edits while mounted; cleared when it unmounts. */
export function useReportUnsavedEdits(unsaved: boolean): void {
  const { setHasUnsavedEdits } = useContext(UnsavedEditsContext);
  useEffect(() => {
    setHasUnsavedEdits(unsaved);
    return () => {
      setHasUnsavedEdits(false);
    };
  }, [unsaved, setHasUnsavedEdits]);
}

export function useHasUnsavedEdits(): boolean {
  return useContext(UnsavedEditsContext).hasUnsavedEdits;
}
