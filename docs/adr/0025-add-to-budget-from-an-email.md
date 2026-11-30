# ADR-0025: "Add to budget" from an email: a manual suggestion, written before the email, with a fixed ID

- Status: accepted
- Date: 2026-11-30

## Context
An unrecognized or ignored email that belongs in the budget had to be typed into the sheet by hand and then dismissed (Stage 7b). The owner wants to add it from Needs attention, with the same editor and the same safe publishing as any suggestion (IMPLEMENTATION_PLAN "Fixes and enhancements before Stage 8", item 5). That takes two writes that DynamoDB can't do as one transaction here:
- creating a suggestion;
- moving the email from `unparsed`/`ignored` to `suggested` with the suggestion linked. This is a versioned put, and it takes the email out of the `byWaiting` index by itself (ADR-0024).

Dismiss can race it, and Dismiss acts in Gmail **before** its own versioned update (ADR-0023). A crash can land between the two writes. The owner rule holds throughout: every email is seen in the app, either in Needs attention, as a suggestion, or dismissed.

## Decision
- **A new suggestion kind, `manual`, and a new interaction action, `create`** (owner decision D4). Both are additive enum values, and `DraftRow.description` became optional (also additive). Every stored record still reads, so there is no schema-version bump (precedent: `dismissedBy`, `unreadable`). A manual suggestion has no operations, `modelId: manual`, confidence 1 and no warnings. Its `draft` holds the prefill: the email's New York send date, and an amount only when the subject and text part show exactly one distinct amount written as money (`$45`, `45.00`). The prefill is code (`singleMoneyAmount`), never the AI (owner decisions D1 and D3; CLAUDE.md rule 4). An HTML-only email gets the date only. The History log says who added it (`create`, "Added from email").
- **Only `unparsed` and `ignored` emails qualify** (owner decision D2). An `unreadable` placeholder has no content to show next to the form.
- **Fixed ID:** `manualSuggestionIdFor(messageId)` hashes `messageId#manual`, a key sync's `messageId#<eventIndex>` never uses. A double click or a retry finds the suggestion an earlier attempt made instead of creating a second one. An email already linked to its manual suggestion answers with it, before the version check.
- **Suggestion first, then the email.** Each interleaving, and how it ends:
  - **Crash between the writes:** a pending suggestion shows in the inbox while the email still waits in Needs attention. Adding again links them. If the leftover was approved or rejected from the inbox meanwhile, the add links it, re-reads its status **after** the link, and resolves the email by the usual rule.
  - **Dismiss wins the email between the writes:** the email update fails. The add re-reads the email, rejects the suggestion it made (with a note in History), and answers `invalid_state`. Nothing stays pending for a dismissed email.
  - **Dismiss acts in Gmail, then the add links, then Dismiss's update fails** (`version_conflict`): the email is labeled or trashed but still shown in the app, as a pending suggestion. A retried Dismiss is refused (the email is `suggested`). Approve or reject resolves the email again, which labeling and trashing both tolerate, and records `resolved`. This is accepted: the email stays visible, and the Gmail action is the one approve or reject would take anyway.
  - **Double click:** one suggestion and one link, and both requests get the same answer.
- The `create` Interaction is written after the suggestion. If that write fails, a retry reuses the suggestion and History lacks the line. This is the same gap as edit and reject, which also write first and audit after.

## Alternatives considered
- **Email first, then the suggestion.** A crash would leave the email `suggested` with no suggestion. It would be out of Needs attention and out of the inbox, so nobody would see it.
- **A random suggestion ID.** A double click or a retry would make a second suggestion, so the same row could be published twice.
- **Reuse kind `fallback`, and record the adder on the email.** That would mislabel a row a person entered as the AI's. It would also add a field to the strict `SourceEmail` for one purpose.
- **Create nothing until Approve** (one request that creates and publishes). Walking away would leave the email in Needs attention. But it would lose Save changes, and it would mix two state machines in one call.

## Consequences
- Clicking Add to budget and walking away leaves a pending suggestion in the Inbox. The email is no longer in Needs attention, so finish it or reject it there.
- Sync and publishing don't special-case `manual`. Publishing branches on kind only for purchase memory and reimbursement copies, and sync never touches a stored email.
- A future AI "draft it for me" would fill the same `draft` (decision D3 deferred it).
