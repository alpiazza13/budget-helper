# ADR-0026: "Ask partner": a flag on a pending suggestion, with a configurable label

- Status: accepted
- Date: 2026-11-30

## Context
The owner reviews every suggestion but often doesn't know what a partner purchase was (a card alert for `SQ *BLUE BOTTLE $38.12`). They want to mark such suggestions so the partner sees just those, fills in the description, and approves or hands them back (IMPLEMENTATION_PLAN "Fixes and enhancements before Stage 8", item 4). The plan said this "adds a field to the stored Suggestion, so a schema version bump and a migration (ADR-0015)".

## Decision
- **A flag, not a status.** `Suggestion.askPartner?: {at, by, question?}` on a **pending** suggestion. `POST /suggestions/{id}/ask-partner {version, question?}` sets it (again: replaces the question); `POST /suggestions/{id}/answer-partner {version, note?}` clears it ("Done, hand back"), and the suggestion stays pending. Both need `write`, are versioned updates and write an Interaction (`ask_partner`, `answer_partner`; the question or reply is the `note`). The state machine (DESIGN §10) doesn't change: approve, reject, edit and pick-row work as before.
- **One fixed flag** (owner decision D1), whose label comes from an optional private config key `PARTNER_REVIEW_LABEL` (default "Ask partner", at most 40 characters, one line). It may hold the partner's name, so it is a `PRIVATE_KEYS` entry (a gitleaks rule is generated from it), it is returned only to signed-in users (`GET /sync/status` → `partnerReviewLabel`, like `gmailAccount`) and never logged. The History lines stay generic ("Flagged for the partner", "Handed back").
- **Approve and reject leave the flag stored** (D2); the flagged list shows pending suggestions only.
- **Same permissions for the partner** (D3): `read,write`, added with `pnpm users:add`. No `approve` permission split.
- **The flagged list filters the existing `byStatus` index** (D4): `GET /suggestions?status=pending&askPartner=true` queries with `FilterExpression attribute_exists(askPartner)`, reading up to `ASK_PARTNER_SCAN_LIMIT` (1000) items of the status per page and keeping the first `limit` matches; the cursor is the last kept item's index key. The pending list holds only what is unreviewed, so in practice a page is exact.
- **No schema-version bump and no migration** (D5): the field and the two Interaction actions are additive. Every stored suggestion and interaction still reads. Same precedent as `dismissedBy`, the `unreadable` disposition and kind `manual` (ADR-0024, ADR-0025).
- The partner bookmarks `/?ask=partner` (D6); no per-user default view.

## Alternatives considered
- A new status `awaiting_partner` — touches the state machine, publishing and every status list for what is only a marker on a pending suggestion.
- User-named labels — a label store, a filter per label and somewhere to manage them, for one use today. Can be added later without breaking the stored flag.
- Building the label as "Ask {name}" from `PARTNER_NAMES` — those are the exact Venmo display-name variants (full names, changed surnames), and the code promises they are never returned or logged.
- A sparse `byAskPartner` GSI (like `byWaiting`, ADR-0024) — exact at any size, but a table change and a local `db:create-tables` step for a list that stays small.
- A schema-version bump with a migration — would rewrite every suggestion only to change a number; no stored item changes shape.
- An `approve` permission so the partner could only edit and hand back — changes the check on four endpoints and every user record.

## Consequences
- **Rolling back to code without this change** fails on a suggestion that has `askPartner` set (`Suggestion` is a strict schema) and on an interaction with a new action (a closed enum): every read that meets one fails as a whole. That is any list page holding it (pending, History's published or rejected), every action on it (edit, approve, reject, retry, email resolve), **sync** (it reads every pending page on each run, so one flagged pending suggestion stops it; a Venmo dedupe lookup also reads published ones), publishing an adjust while a flagged suggestion is `publishing` or `publish_failed`, and the history of every suggestion ever flagged. Handing back clears the flag from a pending suggestion, so do that for every flagged one first; it is the in-app way to keep sync working. It isn't enough on its own: published and rejected suggestions keep the flag (D2) and can't be handed back, and the `ask_partner` / `answer_partner` Interactions stay. So a rollback after the feature was used also needs a one-off cleanup (remove `askPartner` from stored suggestions and delete or rewrite those Interactions); there is no automatic downgrade. The earlier additive changes have the same cost.
- The gitleaks rule matches the whole label only. A nickname in it that isn't in `PARTNER_NAMES` is caught on its own only if it is also listed there or in CI's `PRIVATE_TERMS` (LOCAL_DEV).
- Past about 1000 pending suggestions, a flagged page can be short while `cursor` is set ("Load more").
- The flag stays on published and rejected suggestions; nothing reads it there.
