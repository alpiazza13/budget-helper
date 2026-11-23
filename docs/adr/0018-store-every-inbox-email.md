# ADR-0018: Store every budget-inbox email, not only allowlisted senders

- Status: accepted
- Date: 2026-11-23

## Context
The original design (DESIGN §4.2) ingested only mail from allowlisted senders (`INGEST_SENDERS`, plus the owner's forwards of them and calcio logs); everything else in the inbox was never stored. The reasons were privacy (raw emails are kept in DynamoDB and the blob store, and may be sent to the AI) and noise.

But the budget inbox is a dedicated mailbox: mail lands there because it may matter to the budget. With an allowlist, anything outside it is dropped silently, e.g. a free-text note the owner emails to themself ("today I went to Whole Foods and paid $15 for groceries"), a Zelle notification the partner forwards, or a bank's alerts after it changes its sender address. The owner would rather see every email and dismiss the ones that don't belong in the budget than risk missing one (owner decision, Stage 5a).

## Decision
- Sync stores **every** message in the budget inbox except Spam, Trash, drafts and mail the inbox itself sent (labelled Sent but not Inbox).
- A message no parser handles is stored as `unparsed` with no suggestion and shows under "Needs attention", where the owner can act on it or **Dismiss** it (which trashes it, DESIGN §11).
- From Stage 5b, the AI fallback runs on **every** `unparsed` email (after redaction, DESIGN §12) and may propose all columns, including amount and date; a suggestion whose amount doesn't appear literally in the email is flagged `needs_review`. Emails with nothing budget-related get no suggestion.
- The Gmail listing query (expired-history fallback, `sync:init --since`) lists all mail (`-in:drafts`; `messages.list` leaves out Spam and Trash).
- `INGEST_SENDERS` no longer filters ingestion. It remains the list of known alert senders, whose domains the fixture scrubber keeps.

## Alternatives considered
- **Keep the allowlist** (original design), plus a dedicated subject for the owner's own notes: least data stored, but mail from a new or changed sender is missed without anyone noticing.
- **Store everything, but send only allowlisted senders and the owner's notes to the AI**: same visibility, more private, but e.g. a forwarded Zelle email would get no suggestion.

## Consequences
- Nothing that reaches the inbox is silently dropped; the price is a few non-budget emails (account notices, newsletters) to dismiss.
- More raw email is stored and, from 5b, sent to the AI (redacted). Still well under $1/month at this volume (DESIGN §14). Raw emails remain sensitive data (N2) and are only visible to allowlisted users.
- The first sync after `sync:init --since` stores every non-trashed email received since that date.
- **Account-security mail** sent to the inbox (Google sign-in alerts, "app was granted access", verification codes, password-reset links) is now stored too. Owner decision: it is stored and shown so it can be dismissed, but **never sent to the AI**. In 5b, known account-security senders are excluded from the fallback, and redaction is extended to URLs and short numeric codes.
- **Known senders keep parser-only amounts** (CLAUDE.md rule 4, owner decision): an `unparsed` email with a `parserId` (a known sender whose format drifted) gets an AI description and category only, with no amount or date, plus `needs_review` saying the parser needs updating.
- **Forwards from unknown addresses**: a card alert forwarded by anyone but the owner reaches the parsers now, so it gets `needs_review` (like Venmo).
- Stage 5b must handle a wide variety of unparsed emails gracefully (no suggestion is a valid outcome).
