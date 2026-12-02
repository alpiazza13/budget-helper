/**
 * The card surfaces shared by suggestions and emails (issue #24), so the two can't drift apart. `--accent` equals the
 * page background (`index.css`), so hover and selected only show on a card that has `bg-card`.
 */

/** A card in a list (Inbox, Needs attention, History). Add `LIST_CARD_SELECTED` for the open one. */
export const LIST_CARD = 'bg-card hover:bg-accent block rounded-lg border p-3 text-sm shadow-sm transition-colors';
export const LIST_CARD_SELECTED = 'border-primary bg-accent';

/** The open suggestion or email, next to the list. */
export const PANE_CARD = 'flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-sm';
