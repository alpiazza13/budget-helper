# ADR-0010: The Gmail message (not thread) is the unit of processing and trashing

- Status: accepted
- Date: 2026-11-20

## Context
Gmail groups alerts with identical subjects into one thread, so a thread can hold several unrelated purchases. One Venmo transfer can also arrive as two messages (one per account).

## Decision
- Key everything on the Gmail **message ID** (unique and immutable per mailbox); it is also the ingest dedupe key.
- A message yields 0..N suggestions; a suggestion links to 1..N messages (`sourceMessageIds`).
- Trash with `users.messages.trash` per message, only when all its linked suggestions are published or rejected. Never trash threads; never permanently delete (scope `gmail.modify`).

## Consequences
Thread grouping becomes irrelevant. Cross-message dedupe (Venmo) needs an explicit dedupe key and index.
