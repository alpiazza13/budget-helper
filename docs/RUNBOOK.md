# Runbook

| Symptom | Likely cause | Fix |
|---|---|---|
| `WrongMailboxError: the Gmail token is for a different mailbox than GMAIL_ACCOUNT` | the refresh token was authorized as another account (or `GMAIL_ACCOUNT` is wrong); nothing was read or trashed | Check `GMAIL_ACCOUNT`; then `pnpm gmail:authorize` signed in as the budget inbox, and update `.env` / SSM. |
| Sync fails with `invalid_grant` | Gmail refresh token revoked or expired (password change, app still in *Testing*, 6+ months unused) | Run `pnpm gmail:authorize` as the budget inbox; update `.env` / SSM `gmail-refresh-token`. If it recurs weekly, the OAuth app is in *Testing* (see SETUP §2.4). |
| Sync logs `history cursor expired, falling back` | `historyId` older than Gmail retains (about a week offline) | Automatic: falls back to `messages.list` since last success. If the gap is large, review suggestions for duplicates. |
| Sync stuck / "already running" | stale `lock#sync` lease after a crash | Leases expire after 5 min; to force: `pnpm meta:unlock sync` (only once you're sure no sync is running). |
| `pnpm sync` says "No sync cursor yet" | first run, or after `db:reset` | `pnpm sync:init --from-now` (skip existing mail) or `pnpm sync:init --since YYYY-MM-DD`. |
| Sync summary says "Cursor NOT advanced: N message(s) couldn't be stored" | a Gmail, DynamoDB or blob error on those messages (the `warn sync.message.not_stored` lines name the step and error code) | Usually transient: the next run retries them. If it persists, fix the named cause (DynamoDB Local down? `docker compose up -d`). |
| Sync gave up on a message (`warn sync.message.gave_up messageId=…`; summary "gave up on …"; `lastError` names it) | the same message failed to be fetched or stored in 3 runs spread over at least a day (e.g. a malformed message Gmail can't return), so it stopped holding the cursor back. A pending suggestion may already exist for it (created before its email failed to store) |  Open it in Gmail by ID (`https://mail.google.com/mail/u/0/#all/<messageId>`). If it's a budget email, enter it by hand, or fix the cause and re-list it with `pnpm sync:init --since <its date> --force` (stored messages are skipped). Not a budget email: nothing to do. |
| `warn sync.message.processing_error` | parsing or the suggester failed on one message; it was stored as `unparsed` | It shows under Needs attention. If many, check the parser (RUNBOOK row on template changes) or the suggester. |
| Sync says "duplicate check skipped the sheet for: …" | the dev sheet couldn't be read (permissions, tab title) | Sync still ran. See the Sheets rows below; suggestions from that run may lack `possible_duplicate` warnings for sheet rows. |
| `SyncLockLostError: lost lock#sync during the run` | the run took longer than its lease without renewing (machine asleep?) | Re-run: nothing stored is lost and the cursor didn't move. |
| `SUGGESTER=bedrock arrives in Stage 5b` | `.env` asks for the Bedrock suggester before it exists | Set `SUGGESTER=fake`. |
| `SchemaVersionError: … run pnpm migrate` | code expects a newer item shape than the table holds | `pnpm migrate --dry-run`, then `pnpm migrate` (with `--env` for prod). See ADR-0015. |
| `pnpm migrate` says another run holds `lock#migrate` | a crashed migration run (lease lasts 15 min) | Wait, or `pnpm meta:unlock migrate` if no run is active; then re-run (migrations are idempotent). |
| Publish fails `schema_mismatch` | A header in A–F of the tab was renamed or moved | Restore the header, or update the tab registry in `packages/domain/src/tabs.ts` (+ ADR if meaningful) and redeploy; then **Retry**. |
| Sheets error `HTTP 403 PERMISSION_DENIED` | the spreadsheet isn't shared with the service account, or the wrong `BUDGET_SPREADSHEET_ID` | Share the spreadsheet with the service account's email as Editor (SETUP §2.7); check the ID. |
| Sheets error `HTTP 404 NOT_FOUND` / `400 INVALID_ARGUMENT` on a range | wrong spreadsheet ID, or a `TAB_*_TITLE` that doesn't match the tab's title exactly | The error names the tab by key, e.g. `readHeader(partner_spending)`: fix that `TAB_*_TITLE` in `.env` / SSM. Titles are case- and space-sensitive; errors never print the title, so compare by hand. |
| Sheets/Gmail error ending `[SERVICE_DISABLED]` | the Sheets or Gmail API isn't enabled in the Cloud project | Enable it (SETUP §2.2). Other bracketed codes (e.g. `[RATE_LIMIT_EXCEEDED]`) are Google's own cause codes. |
| Publish fails with `RowNotEmptyError` | the "next row" (after the last date in column A) has content in B–F, e.g. a row typed without a date | Fill in or clear that row in the sheet, then **Retry**. |
| `pnpm test:live` says the spreadsheet is not the dev copy | `BUDGET_SPREADSHEET_ID` points at a spreadsheet whose title lacks `(dev)` | Point `.env` at the dev copy (SETUP §1). Never run live tests against the real Budget. |
| Publish fails `row_moved` | Reimbursement target row was edited, moved, or deleted after the suggestion was made | Open the suggestion, pick the row again from candidates, approve. |
| Publish failed midway | crash/timeout between operations | Click **Retry**: completed ops are skipped; an append in `writing` state is checked for before re-writing. |
| Duplicate row in the sheet | manual entry plus approval, or retry before the idempotency check existed | Delete the duplicate row in the sheet; consider rejecting `possible_duplicate` suggestions by default. |
| Suggestions all say `needs_review` with AI errors | Bedrock throttling, access revoked, or model ID retired | Check CloudWatch logs for the sync Lambda; verify model access and `BEDROCK_MODEL_ID`. |
| A sender's alerts suddenly become `unparsed` | Bank changed the email template | `pnpm fixtures:capture` a sample, scrub it, update the parser + golden test (PARSERS.md). |
| Someone can't sign in | not in Users table, or `email_verified=false` | `pnpm users:add <email> --perms read,write`. |
| Remove someone's access | — | `pnpm users:remove <email>`: takes effect on their next request. |
| Everyone logged out | `session-jwt-secret` rotated | Expected; sign in again. |
| Bill alarm | something outside the design (VPC/NAT, logs, Bedrock loop) | Cost Explorer by service; check that sync Lambda isn't erroring in a retry loop; reserved concurrency is 1. |
