# ADR-0023: One setting for what resolving an email does (none, label, trash)

- Status: accepted; the planned switch to `trash` is now opt-in ([ADR-0028](0028-keep-label-trash-opt-in.md))
- Date: 2026-11-25

## Context
Until now the only choice for a finished email was `GMAIL_TRASH_ENABLED=true|false`: trash it, or do nothing in Gmail (local dev). Before cutting over to the real inbox (Stage 8), the owner wants a reversible step: dogfood against real mail with each finished email labeled `processed` and marked read, then switch to trash once confident. The switch must not change *which* emails are acted on: **an email is trashed if and only if it would have been labeled**. Three places act on a finished email today:
- sync's rule for a second Venmo copy linked to an already resolved suggestion;
- `trashResolvedEmails` after publish or reject;
- Dismiss.

Each of them checks `trashedAt` to avoid acting twice.

## Decision
- **One setting**, `GMAIL_RESOLVE_ACTION = none | label | trash`, replaces `GMAIL_TRASH_ENABLED`.
  - It is required everywhere, with no default; `.env.example` says `none`.
  - A leftover `GMAIL_TRASH_ENABLED` is refused, with a message naming the new key. It is never silently ignored, since an old `true` would otherwise quietly stop trashing.
- **One decision point.** Every caller calls `MailPort.resolve(messageId)`. Only the Gmail adapter reads the setting.
  - `none` makes no request.
  - `label` is one `messages.modify` that adds the `processed` label (owner decision D2: a fixed name) and removes `UNREAD`, so an email is never half-done.
    - The label is found with `labels.list` (names compared case-insensitively), or created if missing.
    - A 409 from a racing `labels.create` lists again.
  - The adapter caches the label's ID. A 400 or 404 with a cached ID looks the label up again and retries once (from review: the owner may delete or recreate the label while the API process or a warm Lambda keeps the adapter).
  - `trash` is `messages.trash`.
  - Each action applies to one message, never the thread, and never deletes permanently.
- **"Already resolved" is one check for every action**: `resolved !== undefined`.
  - `SourceEmail.trashedAt` becomes `resolved: { at, action: 'label' | 'trash' }`: one optional object, so "both or neither" is structural.
  - The caller stores the action the adapter reports as having run.
  - So an email labeled under `label` is never trashed after a switch to `trash` (owner decision B). The owner bulk-trashes the `processed` label in Gmail if wanted; there is no app command for it.
- **Stored shape (owner decision D1):** `EMAILS_SCHEMA_VERSION` 2, and migration `0001-email-resolved` rewrites `trashedAt` to `{ at, action: 'trash' }` (ADR-0015).
  - Each rewrite is conditional on the item's schema version *and* its optimistic-concurrency `version`, so a write by old code during the migration is never overwritten.
  - Writers (sync, the schedule, the API) are stopped while migrating.
- **Listing (owner decision D3):** the expired-history fallback and `sync:init --since` always add `-label:processed` to their search, in every mode. Resolved mail is then left out like trashed mail, including after a `label` → `trash` switch and after a local `db:reset`.
- **CLAUDE.md rule 3 is relaxed (owner decision, item 6 before Stage 8).**
  - Local dev may use `none` or `label`, so labeling real inbox mail during development is allowed. Local dev never uses `trash`.
  - Live tests always use `none`; the Gmail live test builds its adapter with `none` whatever `.env` says.
  - Stage 8's cut-over runs locally with `.env.prod-local` and `trash`. That's why this rule isn't enforced in code.

## Alternatives considered
- **Two booleans (`GMAIL_TRASH_ENABLED` plus a label flag)**: four combinations, one of them meaningless, and nothing ties "label" and "trash" to the same decision.
- **Each caller reads the setting**: four places would have to agree, and a mistake in one breaks "trash iff label".
- **Keep `trashedAt` and add the new fields beside it (no migration)**: two fields would mean "done" forever. A check left on `trashedAt`, or on `action === 'trash'`, would trash an email labeled earlier, quietly breaking decision B. ADR-0015 rejects upgrade-on-read.
- **`-label:processed` only under `label`**: means the same thing with one more mode-dependent branch, and is wrong right after a switch to `trash`.

## Consequences
- **A switch between modes changes only what happens in Gmail.** One test runs every resolve situation in all three modes and checks that the same messages reach `resolve`.
- **Emails resolved under `none` stay unresolved.** Nothing is stored for them, so they aren't acted on later after a switch, unless a sibling suggestion of the same email is resolved afterwards.
- **One rare retry case can still trash a labeled email.** Dismiss acts in Gmail before its versioned update and finishes on retry. A `version_conflict` under `label`, then a switch to `trash`, then the retry, trashes an email that was already labeled. This is rare and harmless.
- **Labeled mail stays in the inbox.** History paging is unaffected: labeling adds `labelsAdded` entries, and sync reads `messageAdded` only.
- **Some Gmail behavior is unverified until it runs live.**
  - How `-label:processed` behaves while the label is missing (it must hide nothing). A read-only live test checks this.
  - `messages.modify` with a user label plus `removeLabelIds: ['UNREAD']`.
  - `labels.create` answering 409 for an existing name.
  - The last two are seen on the first `label` run (IMPLEMENTATION_PLAN Stage 8 step 1).
- **The migration needs a quiet window.** After pulling, run `pnpm migrate` once; until then the app refuses version-1 emails. On AWS it runs before the deploy (DEPLOY). Old code still running after the migration could create new version-1 emails that the recorded migration never revisits, so writers stay stopped from the migration until the new code is live (RUNBOOK).
