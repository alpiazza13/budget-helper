# ADR-0020: Publish inside the approve request; a crash is resumed by retry

- Status: accepted
- Date: 2026-11-24

## Context
Approving a suggestion writes one to three things to the sheet (an append, a price adjust, the partner's row) and then may trash emails. Each write is a Google call that can fail, time out or lose its response after the write landed. The approve endpoint could do the work itself, or hand it to a background job (as "Sync now" does) and let the UI poll. Whichever it does, a crash or a lost response must never double-append, subtract a reimbursement twice, or silently drop a row (DESIGN §10, N5).

## Decision
Owner decision D3 (Stage 6b): `POST /suggestions/{id}/approve` and `/retry` publish **inside the request** (`PublishService`) and answer with the suggestion as it ends: `published`, or `publish_failed` with a value-free `publishError` code (`schema_mismatch`, `row_moved`, `row_not_empty`, `row_out_of_range`, `sheets_error`, `lease_lost`, `internal`).

- **Locks first.** `lock#publish:<id>` plus `lock#sheet:<tab>` for every tab touched, in tab order, are leased (2 minutes, renewed before each operation) **before** the versioned transition to `publishing`. A held lock answers `409 sheet_busy` and changes nothing.
- **Every op's state is persisted before the Sheets call it guards.** An append records `writing` with its intended row, then writes. An adjust records `writing`, then writes the new absolute price to column E.
- **Resume rules** (retry, or the same publish after an error):
  - an append in `writing` is `done` only if **its intended row** holds exactly its content; otherwise it is written again at the next empty row. An identical row elsewhere is never taken as its own: two same-day subway rides look identical, and taking the other one would silently drop a row.
  - an adjust compares the row with its snapshot: as snapshotted → write; showing the adjusted price **and** the op was `writing` → `done` (no second subtraction); else exactly one matching row elsewhere (after a `writing` attempt, an already-adjusted match counts too), or `row_moved`.
  - a failed op that had reached `writing` stays `writing` (the write may have landed); one that hadn't becomes `failed` and starts over.
- **A crash** (process dies) leaves the suggestion `publishing` with its leases held. `retry` is refused (`sheet_busy`) until they expire, then resumes by the rules above. Nothing resumes it automatically: the web app (Stage 7a) offers retry on a stale `publishing` suggestion.
- **Two reimbursements of one row:** an adjust is refused (`invalid_state`) while another suggestion's adjust of the same row (by row number or snapshot) stopped in `writing`, checked under the tab lock. Otherwise B's write could make A's retry believe A's own write had landed.
- **Only pick-row sets an adjust's row** (owner decision D2): the server reads the row from the sheet; edits keep the stored `rowRef`. After `row_moved` a new row can be picked on a `publish_failed` suggestion for an adjust not yet written, then retried.
- A concurrent change that doesn't touch the publish (sync linking a second Venmo copy) is re-applied onto the fresh copy after renewing the leases; anything else stops the publish as `lease_lost`, writing nothing more.

## Alternatives considered
- **Background publish with polling** — the UI would need polling or push for something that usually takes 1–3 seconds, and on AWS a second async Lambda path. No safety gain: the same resume rules are needed either way.
- **Search the last N rows for the append's content on resume** (the original plan, ARCHITECTURE §6.3) — rejected in review: an identical neighbouring row (same date, description, method and price) is common, and taking it as ours drops the second purchase without any error.
- **Automatic resume of stale `publishing`** (e.g. by sync) — extra moving parts for a rare event; a visible retry is enough for one household.

## Consequences
- Approve responses take as long as the Sheets writes (a few seconds at most; the Lambda timeout must allow ~30 s in Stage 9a).
- If rows above an append are deleted after its write landed but before the retry, the retry appends a duplicate. The same happens if Sheets reads a landed row back differently from what was written; the live test (`publish.live.test.ts`) confirmed the round trip on the dev copy.
- If a payer's provisional append is still `writing` when a new row is picked after `row_moved`, it keeps its provisional content (so the retry can recognise it); if that write hadn't landed, the provisional row is written rather than the copied original.
- The in-flight check reads the eventually consistent `byStatus` index: two approvals of one row within about a second could still miss each other.
