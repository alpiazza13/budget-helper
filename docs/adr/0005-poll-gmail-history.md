# ADR-0005: Poll Gmail history instead of push notifications

- Status: accepted
- Date: 2026-11-20

## Context
Gmail supports push via `users.watch` → Cloud Pub/Sub → HTTPS endpoint. Suggestions are reviewed in batches, so latency of minutes is irrelevant.

## Decision
Poll every 15 minutes (EventBridge Scheduler) plus a "Sync now" button. Each run calls `history.list` from the stored `historyId`; if the cursor has expired, it falls back to `messages.list` with the ingest query since the last success (amended by [ADR-0018](0018-store-every-inbox-email.md): the fallback lists all mail, Trash excluded). Sync is written as an idempotent "process everything since cursor X", so push can trigger the same code later.

## Alternatives considered
- **Push (watch + Pub/Sub)**: near real-time, but needs a Pub/Sub topic and subscription, endpoint verification, and a watch renewal at least every 7 days, all for no visible user benefit.

## Consequences
Up to 15 minutes of delay; about 3k Lambda invocations a month (free tier). Adding push later is additive.
