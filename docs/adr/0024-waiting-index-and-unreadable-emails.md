# ADR-0024: A sparse index of waiting emails, and placeholders for emails sync gave up on

- Status: accepted
- Date: 2026-11-25

## Context
Owner rule (Stage 7b): **every email that reaches the budget inbox is seen in the app**, and leaves Needs attention only by Dismiss. Two gaps broke it (IMPLEMENTATION_PLAN "Fixes and enhancements before Stage 8", item 3):
- **Emails sync gave up on.** A message that can't be fetched or stored in 3 runs over at least 24 h is given up on, so one poison message can't freeze the cursor (ARCHITECTURE §6.2). Afterwards it existed only as one log line and in the cursor's `lastError`, which the next run overwrites.
- **The waiting list wasn't exact.** `GET /emails?dismissed=false` read the `byDisposition` index newest first and filtered dismissed emails out. DynamoDB applies the filter after `Limit`, so the repo repeated the query at most 5 times (about 250 items). Dismissed emails stay in that index forever. Once about 250 of them sat ahead of an email still waiting, a page came back empty, and that email was hidden behind "Load more" and missing from the nav count.

## Decision
- **A sparse GSI `byWaiting`** on `SourceEmails` (PK `waiting` S, SK `internalDate` N) holds only the emails still waiting.
  - `waiting` is a **storage-only attribute derived in the repository**. It is never set by callers. `DynamoEmailsRepo`'s `to()` writes `waiting = disposition` for `unparsed`, `ignored` and `unreadable` emails without `dismissedAt`, and `from()` strips it. So every write keeps the index right: `create`, and `update`, which is a full versioned put (dismiss, resolve, sync linking). `SourceEmail`, a strict schema, doesn't change, and a caller passing `waiting` is refused.
  - Resolving an email in Gmail doesn't take it out of the index. Only Dismiss does.
  - `GET /emails?dismissed=false` for those dispositions reads `byWaiting`: one query per page, exact however long the history. `dismissed=true`, the unfiltered listing and `suggested` keep `byDisposition`. The two indexes' cursors are refused by each other.
- **Emails sync gave up on are stored as placeholder records** with a fourth disposition, `unreadable` (owner decision Q1). A placeholder carries only the message ID and `gaveUp { at, firstFailedAt, runs, step, code }`: no content and no address, with an empty sender and subject, no blobs, and `threadId` absent. Its `internalDate` is the time of the first failure, because the receive time isn't known.
  - Because a placeholder is an email record, it joins `byWaiting`, the nav count, Dismiss (`MailPort.resolve`, best effort), History and `dismissedBy` without code of its own.
  - It is created once, when sync first gives up on the message. An existing record (`AlreadyExistsError`) counts as done.
  - If writing the placeholder fails, the message keeps holding the cursor for that run, and the next run gives up on it and records it (owner decision Q2).
  - A message given up on by code from before this change (still on the cursor's `failing` list) is recorded the next time it is listed and fails, best effort. It already no longer holds the cursor, so a failed write there doesn't hold it either. Advancing without the record would lose the email from the app, which is the bug being fixed. The same storage failing usually means the cursor couldn't advance anyway.
- **No schema-version bump.** The `unreadable` value, the optional `gaveUp` and the optional `threadId` are additive (the precedent is `dismissedBy`, ADR-0015). `waiting` is storage-only, so the stored shape of `SourceEmail` doesn't change either. This is an exception to `scripts/migrations/README.md`'s "bump with each migration": migration `0002-email-waiting` only backfills `waiting` on stored waiting emails.
  - The backfill runs through `repo.update(email, email.version)`. Before each try it re-reads the email and skips it if it is now dismissed or no longer waiting (e.g. now `suggested`), and a version conflict tries again, so a Dismiss racing the backfill is never undone.
- **Local tables learn new GSIs.** `pnpm db:create-tables` (`createTables`) adds any GSI an existing table lacks with `UpdateTable`, one per call, waiting until it is ACTIVE. It never changes or removes an existing one, and the data is kept. DynamoDB fills a new GSI from the stored items, so the index and the migration can run in either order. AWS tables are created fresh by CDK in Stage 9 from the same `TABLES`.

## Alternatives considered
- **Move dismissed emails to their own disposition** (e.g. `dismissed_unparsed`) so `byDisposition` itself holds only waiting ones. This loses what the email was. It changes every reader of `disposition` and needs a schema bump and a migration that rewrites the key of every dismissed email. The sparse index changes nothing visible.
- **Set `waiting` at each call site** (sync, dismiss). The next full versioned put by any other caller would drop it, so the index would drift.
- **A capped list of given-up messages in one Meta item.** `SourceEmail` would stay unchanged, but it needs its own endpoints, its own versioned dismiss and its own History handling. A cap also means deciding what happens when the list is full, which runs against "every email is seen".
- **Advance the cursor even if the placeholder can't be written** (the plan's first wording). It can lose the email from the app silently, which is the very bug.

## Consequences
- Needs attention and its count are exact and cheap however many emails are dismissed. GSI reads are eventually consistent, so a just-dismissed email may show for a moment after a reload. The web app already removes it at once.
- A message sync gave up on is never retried. A later fallback listing finds the placeholder and skips the message as stored. The owner opens it in Gmail, types the row by hand if it belongs in the budget, and dismisses it.
- A suggestion created before its email failed to store now shows that email as "couldn't be read" instead of a missing ID. The placeholder isn't `suggested`, so resolving after publish skips it; it waits in Needs attention until dismissed.
- The migration bumps each backfilled email's `version`. Stop writers while migrating, as for every migration.
- **Without a schema bump, nothing refuses data that hasn't been migrated** (from review). Tables that got `byWaiting` from `pnpm db:create-tables` while `pnpm migrate` hasn't run list only the waiting emails written since, and show older ones nowhere, with no error. This matters only locally, since AWS tables are created fresh in Stage 9. So `db:create-tables` says to run `pnpm migrate` whenever it adds an index, and LOCAL_DEV gives both steps together. A bump to version 3 would have made every repo refuse the old items, at the cost of rewriting every email for one attribute that only the index reads.
- **Older code can't read the new data**: `SourceEmail` is strict, and code from before this change doesn't strip `waiting` or know `unreadable`, `gaveUp` or a missing `threadId`. This is the same as for any additive field (`dismissedBy`). A rollback needs a forward fix (code that strips `waiting`), not a plain revert, and old and new code must not write side by side (stop writers across a deploy, Stage 9).
