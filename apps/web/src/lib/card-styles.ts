/**
 * The card surfaces shared by suggestions and emails (issue #24), so the two can't drift apart. `--accent` equals the
 * page background (`index.css`), so hover only shows on a card that has `bg-card`. The selected card swaps `bg-card`
 * for `bg-accent` (`cn` keeps the later class) and stands out by its `border-primary` against the white cards around it.
 */

/** A card in a list (Inbox, Needs attention, History, Rules versions). Add `LIST_CARD_SELECTED` for the open one. */
export const LIST_CARD = 'bg-card hover:bg-accent block rounded-lg border p-3 text-sm shadow-sm transition-colors';
export const LIST_CARD_SELECTED = 'border-primary bg-accent';

/** The open suggestion or email, next to the list. */
export const PANE_CARD = 'flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-sm';
