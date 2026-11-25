import type { ResolveAction } from '@budget-helper/contracts';

/**
 * What resolving an email does in Gmail, in plain words, for the Dismiss and Reject dialogs (`GMAIL_RESOLVE_ACTION`,
 * from `GET /sync/status`). Trash is only mentioned when the action is `trash`. `undefined`: the status isn't loaded
 * yet, so nothing specific is promised.
 */
export function resolveEffect(action: ResolveAction | undefined): string {
  switch (action) {
    case 'trash':
      return 'it moves to Gmail’s Trash';
    case 'label':
      return 'it gets the “processed” label in Gmail and is marked read (it stays in the inbox)';
    case 'none':
      return 'nothing happens to it in Gmail (resolving is off here: only logged)';
    case undefined:
      return 'Gmail handles the email as the server is configured to';
  }
}

/** The same, starting a sentence. */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
