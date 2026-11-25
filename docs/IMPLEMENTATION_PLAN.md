# Budget Helper — Implementation Plan

Built in stages. **Each stage ends with**: `pnpm typecheck && pnpm lint && pnpm test` green, gitleaks clean, docs updated (including any new ADR), and a short "Stage N done" entry in [CHANGELOG.md](../CHANGELOG.md). Hand one stage at a time to Claude Code, and point it at [CLAUDE.md](../CLAUDE.md), [DESIGN.md](DESIGN.md) and [ARCHITECTURE.md](ARCHITECTURE.md).

Stages 0–8 run **entirely locally**. AWS starts in Stage 9.

**One stage = one PR.** Large stages are split into sub-stages (`5a`, `5b`, …), each a separate PR with its own branch (`stage-5a-…`), "Done when" and CHANGELOG line ("Stage 5a done"). Sub-stages run in order; `/implement stage 5a` picks one. The split keeps each PR reviewable (Stage 2 was ~2,000 lines of code and tests) and lets work that doesn't need an owner prerequisite (AWS access, parsing rules, DNS…) go ahead while it's being set up. Each sub-stage lists the prerequisites it needs from the owner.

---

## Stage 0 — Repo scaffold and guardrails
- pnpm workspace with `apps/api`, `apps/web`, `packages/{contracts,domain,app-services,adapters,api-client}`, `infra/`, `scripts/`.
- TypeScript strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), a shared `tsconfig.base.json`, project references.
- ESLint (flat config, typescript-eslint, import boundaries enforcing the dependency rule) + Prettier.
- Vitest workspace config.
- `.nvmrc` + `engines` pinned to the Node LTS major supported by Lambda.
- `.gitignore`: `.env*` (except `.env.example`), `secrets/`, `.data/`, `.gitleaks.private.toml`, fixture captures.
- `scripts/config-check.ts` (`pnpm config:check`): loads `.env` through the zod config schema and prints each key as `set` / `missing` / `invalid (<reason>)`, **never the values**. Exit code is non-zero if anything required is missing or invalid. This is the first debugging step for config problems.
- `scripts/gen-private-gitleaks.ts`: reads `.env` → writes `.gitleaks.private.toml` with rules for `PARTNER_NAMES`, `TAB_PARTNER_SPENDING_TITLE`, `CARD_ROUTES` digits, `SELF_EMAILS`, `GMAIL_ACCOUNT`, `BUDGET_SPREADSHEET_ID*` (extends the default ruleset).
- Pre-commit hook (lefthook): gitleaks on staged files with the default + private config, lint-staged formatting.
- GitHub Actions CI: install, typecheck, lint, test, gitleaks (default rules + private config built from a `PRIVATE_TERMS` repo secret), build.
- `docker-compose.yml` with `amazon/dynamodb-local` (+ optional `dynamodb-admin` profile).
- Docs: README quickstart, LOCAL_DEV, CLAUDE.md, ADRs copied in.

**Done when**: `pnpm i && pnpm test` passes on a clean clone, and a test commit containing a value from `.env` is blocked by the hook.

## Stage 1 — Domain core (pure)
- `packages/contracts`: zod schemas for `TabKey`, `SpendingRow`, `CalcioRow`, `Operation`, `OpStatus`, `Suggestion` DTO, `Warning`, API error shape.
- `packages/domain`:
  - money (cents ⇄ display), date utils with `America/New_York` (`@date-fns/tz`), tab-specific date formatting (`M/D/YYYY`, `M/D/YY`).
  - tab registry (`TABS`) + `rowToSheetValues(tabKey, row)` and `sheetValuesToRow`.
  - `normalizeMerchant()` (case, punctuation, store numbers, processor prefixes like `SQ *`, `TST*`).
- Unit tests for all of the above.

## Stage 2 — Parsers and routing
- Parser interface: `{ id; matches(meta): boolean; parse(msg): ParsedEvent[] }` plus a registry ordered by specificity.
- `scripts/fixtures-capture.ts`: pulls N messages matching a Gmail query (read-only scope) into gitignored `fixtures-raw/`. `scripts/fixtures-scrub.ts`: replaces every private value from `.env` and any 8+ digit run, and writes to `packages/domain/test/fixtures/<parser>/` for commit. **Review scrubbed fixtures by eye before committing.**
- Parsers: `wellsfargo-card`, `bofa-card`, `target-card-forwarded`, `venmo` (paid / paid-you / paid-to-your-account / request → ignore / statement → ignore; direct and forwarded), `calcio-update` (detection + raw text only), `forwarded-unwrap` helper.
- Routing: `CARD_ROUTES` lookup (exact last 4, then wildcard), Venmo owner by envelope, counterparty class (self / partner / friend).
- Venmo dedupe key.
- Golden tests per parser (fixture → expected events JSON).

**Done when**: every fixture parses to the expected events, and unknown formats produce an `unparsed` result instead of throwing.

*Done; notes for later stages:* `gmail:authorize` was pulled forward from Stage 4. Fixtures are decoded folders, not `.eml` ([ADR-0014](adr/0014-decoded-fixture-format.md)). Stage 5's ingest filter must accept Target alerts forwarded by the owner (their sender is now in `.env.example`'s `INGEST_SENDERS`).

## Stage 3 — Persistence
- Table definitions module (shared with CDK later), `scripts/create-local-tables.ts`.
- Repositories with zod validation and `schemaVersion`: Users, SourceEmails, Suggestions (conditional `version` updates), Interactions, Memory, ParsingRules, Meta (cursor, leases, migrations, vocab cache).
- Lease-based lock helper (`acquire(name, ttl)`, `release`).
- Blob store: filesystem (`.data/blobs`) and S3 implementations behind `BlobPort`.
- Migration runner: `scripts/migrate.ts` runs `scripts/migrations/NNNN-*.ts` not yet recorded in `Meta`.
- CLI: `pnpm users:add <email> --perms read,write[,admin]`, `users:list`, `users:remove`.
- Integration tests against DynamoDB Local.

*Done; notes for later stages:* `db:reset --yes` and `meta:unlock <name>` were added (LOCAL_DEV and RUNBOOK already referred to them). Strict `schemaVersion` reads plus migrations ([ADR-0015](adr/0015-schema-versions-and-migrations.md)). DynamoDB integration tests are skipped locally when DynamoDB Local is down and required in CI. Data CLIs need only the AWS/data config keys (`loadDataConfig`). For Stage 5a: `findByDedupeKey` reads an eventually consistent GSI, so sync must also track dedupe keys it created in the current run. For Stage 9a: the S3 blob store has only been tested with a stubbed client; verify it against the bucket (see 9a). For Stages 5–6: `SourceEmail` and `Suggestion` updates carry `expectedVersion`; on `VersionConflictError`, re-read and retry (sync) or return `version_conflict` (API); `NotFoundError` maps to `not_found`.

## Stage 4 — Google adapters
- ~~`scripts/gmail-authorize.ts`~~: done in Stage 2 (needed to capture fixtures); writes the refresh token into `.env`. Before sync relies on it, move the OAuth app to *In production* (SETUP §2) so the token stops expiring after ~7 days, and re-authorize.
- Gmail adapter: `history.list` paging, 404 fallback to `messages.list(q, after:)`, `messages.get(full)` → MIME decode (HTML, text, headers), `trash` guarded by `GMAIL_TRASH_ENABLED`.
- Sheets adapter (service account): `readHeader`, `readRows(range)`, `findNextEmptyRow` (column A), `writeRow(A:F)` with `USER_ENTERED`, `writeCell`, category vocab reader (distinct C from the last 500 rows).
- Unit tests with recorded responses; live tests against the **dev spreadsheet** behind `LIVE_TESTS=1`.
- Live-test assertions for Stage 1 assumptions: text written with a leading apostrophe (`'=1+1`, `'3/4`, `''Tis`) reads back as exactly `=1+1`, `3/4`, `'Tis`; a hand-typed `11/17` period reads back as `11/17` via the `FORMATTED_VALUE` render (ARCHITECTURE §3).

*Done; notes for later stages:* The OAuth app is *In production* and the token was re-issued (SETUP §2.5 records what publishing needed: a homepage and privacy policy, now on GitHub Pages). Official per-API Google clients behind `callGoogle`, which makes errors value-free; messages are fetched `format=raw` and decoded with the fixtures' `postal-mime` ([ADR-0016](adr/0016-google-clients-and-raw-mime.md)). Rows are read in one grid-data request carrying both renders, instead of two reads. `writeRow` also refuses a non-empty target row, and adds blank rows to a full tab (owner decision, [ADR-0017](adr/0017-grow-full-tabs.md); found by the live test: Sheets refuses to read or write past the grid). Live tests (`pnpm test:live`) passed against the dev copy and the inbox, confirming both Stage 1 assumptions; a made-up Gmail ID like `ffff…` gets a 400, not a 404. For Stage 5a:
- `pnpm sync:init --from-now` = `MailPort.currentHistoryId()`.
- `listNewMessageIds` returns every added message, not just ingest senders. (Stage 5a ended up storing them all, ADR-0018.) On a fallback, pass `fallbackSince` = last success minus a margin; the fallback excludes Trash.
- `trash` returns `'disabled'` when `GMAIL_TRASH_ENABLED=false`: log `would trash <id>`.
- Catch `GoogleApiError` with `reason: 'invalid_grant'` to point at RUNBOOK (re-authorize). `WrongMailboxError` (the token isn't for `GMAIL_ACCOUNT`) must stop the run without advancing the cursor.

For Stage 6b: `SchemaMismatchError` → `schema_mismatch`, `RowNotEmptyError` → `publish_failed` with a "next row isn't empty" message, `RangeError` from `writeRow` (target more than 10 rows past the end of the tab) → `publish_failed`. An append op in `writing` must first look for its own content (DESIGN §10) **before** calling `writeRow`: if a write landed but its response was lost, the retry would otherwise hit `RowNotEmptyError` on its own row. Create one `SheetsAdapter` per invocation, since the header check is cached for the adapter's lifetime.

## Stage 5 — Suggestion engine and sync (CLI end-to-end)
Three PRs. Together they reach the original goal: `pnpm sync` against the real inbox (trash disabled) creates sensible pending suggestions in local DynamoDB, and re-running it creates no duplicates.

## Stage 5a — Ingest and sync with the fake suggester
- ~~Ingest filter (PARSERS.md step 1): `INGEST_SENDERS`, plus messages from `SELF_EMAILS` that are a forward of an allowlisted sender (Target, Venmo) or match `CALCIO_SUBJECT_REGEX`.~~ Replaced during review by storing every inbox email ([ADR-0018](adr/0018-store-every-inbox-email.md), owner decision).
- Suggestion builder (domain): events + routing → draft operations (purchase → `append`; Venmo payment → `append`; reimbursement → `adjust` without a preselected row, plus the partner `append` per DESIGN §8), warnings (`needs_review` for unknown cards / unknown Venmo owner, `possible_duplicate`).
- Venmo dedupe lookup tries the key's date ±1 day (DESIGN §8). Consider using the direct copies' `To:` address as stronger evidence of the account owner than "direct ⇒ `VENMO_DIRECT_OWNER`" (open question Q1); `MessageView` doesn't expose `to` yet.
- `SuggesterPort` + `FakeSuggester` (deterministic, for tests and offline dev).
- `SyncService` per ARCHITECTURE §6.2; `pnpm sync` CLI prints a run summary; `pnpm sync:watch` repeats every 15 min; `pnpm sync:init --from-now` sets the starting cursor (also used at cut-over, Stage 8).

**Prerequisites**: Stages 3–4 merged; `GMAIL_REFRESH_TOKEN` valid (re-run `pnpm gmail:authorize` after moving the OAuth app to production, Stage 4); ~~`INGEST_SENDERS` in `.env` includes Target's sender~~ (no longer needed: ADR-0018); DynamoDB Local running.

**Done when**: `pnpm sync` with `SUGGESTER=fake` against the real inbox (trash disabled) stores emails and creates pending suggestions with correct amounts, dates, tabs and methods; re-running creates no duplicates; both copies of a self↔partner transfer end up on one suggestion (test).

*Done; notes for later stages:* Owner decisions: every inbox email is stored, not only allowlisted senders (ADR-0018, decided during the PR walkthrough); calcio logs get a suggestion from the fake extraction (location `unknown`, `needs_review`); unparsed emails get none until 5b. `sync:init --since YYYY-MM-DD` was added next to `--from-now` (`SyncCursor.startFrom`, `MailPort.listMessageIdsSince`). `possible_duplicate` checks pending suggestions **and** the tab's last 200 sheet rows (sync reads the dev sheet; a read failure only skips that check). A direct (auto-forwarded) Venmo copy addressed to one of `SELF_EMAILS` is the owner's (DESIGN §7; the envelope now carries `to`). Additions: one payer/payee rule for all Venmo cases (DESIGN §8); a linking guard (link only a single copy from the other account; ARCHITECTURE §6.2); `AdjustOperation.rowRef` is optional until a row is picked; the failure policy (cursor held while a message can't be stored; post-fetch failures stored as `unparsed`). The real-inbox run had only one non-trashed ingest message since Nov 1 (a card purchase: correct tab, amount, date and method; re-run created nothing); the Venmo and calcio paths are covered by the fixture-driven builder test and the service tests, and get real traffic in Stage 8.
- 5b: add `fallbackExtract` to `SuggesterPort` and call it from `SyncService.process` for **every** `unparsed` result, any sender (after redaction; ADR-0018). Its schema proposes all columns including amount and date (e.g. the owner's note "today I went to Whole Foods and paid 15 dollars for groceries" → today's New York date, $15.00, "Whole Foods", groceries), with the amount-appears-in-text check, and may return "nothing budget-related" (no suggestion; the email stays in Needs attention). Exceptions (owner decisions, ADR-0018): results with a `parserId` (known sender, format drift) get description and category only, with no amount or date, plus `needs_review` (CLAUDE.md rule 4); known account-security senders (e.g. Google account mail) never go to the AI; redaction also masks URLs and short numeric codes; add `BEDROCK_*` to `SYNC_CONFIG_KEYS` and remove the `SUGGESTER=bedrock` refusal in `scripts/lib/sync-wiring.ts`; `new_category` needs the vocab (Meta `vocab#<tab>` cache). Enrichment requests never carry the Venmo counterparty's name (only its class); keep it that way unless there's a reason. A suggester that **throws** makes sync store the email as `unparsed` with no suggestion and no retry: `BedrockSuggester` must instead retry once and return only the deterministic fields + `needs_review` (DESIGN §12), so a Bedrock throttle never loses a known-sender email.
- 5c: replace the fake calcio location with memory lookups (`UNKNOWN_VENUE` + the venue warning live in `calcioDraft`).
- 6b: "Sync now" (`POST /sync`) gets a cooldown: refuse with 429 (`retry_after`) if the last run started less than 5 minutes ago (owner decision, Stage 5b; AI cost is already bounded by the daily limit, this protects Gmail/Sheets quotas and stops runs stacking up).
- 9a: a run with `SyncCursor.floodAllowed` set re-fetches a trashed flood's whole backlog every run (trashed mail is skipped, never stored). If that outlasts the Lambda timeout, the run never writes the cursor, so the give-up rule can't act and the flag stays: document in DEPLOY/RUNBOOK that such a backlog is finished with `pnpm sync` from a laptop (`--env` prod), and consider an alarm on Lambda timeouts.
- 9a: the sync Lambda's async invocations must not be retried automatically (`MaximumRetryAttempts: 0`; the next schedule picks up the work), and the alarms must catch a tripped flood breaker (`SyncFloodError` in `lastError`, logged as `error sync.flood`): the existing "no successful sync for 2 hours" alarm does, but a log-metric alarm on `sync.flood` says why. Bedrock calls keep going through a **separate Bedrock-only role** that the sync Lambda assumes just for them (as `BEDROCK_AWS_PROFILE` does locally). Do **not** make it the Lambda's own role: the kill switch (SETUP §4.5) attaches a deny-all policy, which would also cut DynamoDB, S3, SSM and logs. The Lambda role needs `dynamodb:UpdateItem` on Meta (the daily AI counter, besides Get/Put/Scan); without it every AI call fails as retryable and sync eventually gives up on those messages.
- 6b: publishing must refuse an `adjust` without `rowRef`; picking a candidate for a self↔partner reimbursement should copy the original row's date, description, category and period into the payer's provisional `append` (DESIGN §8, Q3). Reuse `allSuggestionsResolved` (domain) for the trash rule and `emailBlobKeys` (app-services) for raw-email reads. A suggestion's source email can be missing (sync created the suggestion, then gave up on storing the email, RUNBOOK): loading and trashing must handle that. Suggestion IDs are derived from the message (`suggestionIdFor`), so they sort by email receive time, not creation time: list by `createdAt` (the `byStatus` index), never by ID.

## Stage 5b — AI suggester (Bedrock)
- `BedrockSuggester` (Converse API, forced tool use, zod-validated, one retry; on failure only the deterministic fields + `needs_review`).
- Prompt builder: active rules + tab schema + vocab + ~50 recent rows + memory hits + event JSON. Prompts live in `packages/adapters/src/bedrock/prompts/` as versioned templates.
- Redaction for the fallback path; the amount-appears-in-text check.
- Seed: `pnpm rules:set ./my-rules.md` (rules text stays out of git: it lives in the DB, and the local file is gitignored).
- `pnpm eval` script (see ARCHITECTURE §10).

**Prerequisites**: AWS profile with Bedrock model access, `BEDROCK_MODEL_ID` set (SETUP §4); the owner's parsing-rules text.

**Done when**: `pnpm sync` with `SUGGESTER=bedrock` fills sensible descriptions, categories and periods; `pnpm eval` reports field-level agreement over the fixtures.

*Built; notes for later stages:* Owner decisions: Anthropic's Bedrock SDK with structured outputs instead of Converse + forced tool use, model Claude Haiku 5.5 via the `us.` inference profile (D1, ADR-0019); a fallback that can't propose a complete row keeps a partial `Suggestion.draft` with no operations (D2); eval expectations are owner-written `enrichment.expected.json` files next to the fixtures (D3); fallback redaction also replaces the configured names with `[owner]`/`[partner]` (A1); stay on Bedrock while the account's Anthropic access is pending with AWS Support, rather than the Anthropic API or a non-Anthropic model. Deviations: the degraded path (placeholders + `needs_review` when enrichment fails) lives in `SyncService`, not in `BedrockSuggester`, so it applies to any suggester and can add the warning; a failed fallback leaves the email `unparsed` (not retried); the AI amount is a quote that code finds and parses (`amountFromQuote`), and the fallback date must be within 60 days before / 1 day after the send date; phone numbers are masked too. The Anthropic SDKs are pinned to releases at least two weeks old (two transitive overrides). Added during the PR walkthrough (owner decisions, DESIGN §12): **spending guards** (at most 100 AI calls per sync run and 100 per New York day via the Meta `ai-usage#<date>` counter; a **flood breaker** that stops a run listing more than 500 not-yet-stored messages, `pnpm sync --allow-flood` to override, `SyncCursor.floodAllowed` to finish an allowed backlog; `BEDROCK_AWS_PROFILE` and an automatic $5-budget kill switch on a Bedrock-only role, SETUP §4.5) and **`SUGGESTER=off`**, AI off for production: the first version can ship before Bedrock access is granted, with placeholder descriptions and categories, unparsed mail in Needs attention, nothing counted. The review rule now says every commit is reviewed before it's pushed (CLAUDE.md, `/implement` Phase 4). Unverified until the account has Bedrock access: whether the Mantle endpoint takes the `us.` inference-profile ID or the bare model ID (SETUP §4), whether the role's `bedrock-invoke` permission (`bedrock-mantle:*`) is enough, whether Haiku 5.5 accepts the structured-output schemas with effort `low`, answer quality and real token cost (the real-inbox run with `SUGGESTER=bedrock` and `pnpm eval`). Until then 5b's "Done when" is not met (it needs `SUGGESTER=bedrock`); the app works with `SUGGESTER=off` meanwhile.
- 5c: `BedrockSuggester.extractCalcio` still delegates to the fake extraction: add a `calcio-extract@1` prompt (date resolved against the New York send date, which `dateWithWeekday` helps with) and the venue memory.
- 6b: a `fallback` suggestion may have no operations and a `draft` instead; approving it must first turn the completed draft into an `append` (validated against the strict row schema). Publishing refuses empty operations. Publishing should write merchant memory (`merchant#<normalized>`), which the AI context already reads.
- 7a: the editor shows `draft` fields pre-filled, with the missing ones (amount, date, tab, method) highlighted. Add a **"Retry AI"** action for unparsed emails (a fallback that failed, e.g. an expired AWS session or throttling, or emails stored before `SUGGESTER=bedrock`): sync never re-processes stored emails. Retrying inside sync was considered in the 5b review and rejected: under the existing give-up policy, a day-long outage would make sync give up on those messages and never store them.

## Stage 5c — Calcio and reimbursement candidates
- Calcio: AI extraction with date resolution in NY time (relative to the send time); the notes-overlap check; team→venue memory bootstrapped from existing calcio rows; `needs_review` when the venue is a guess.
- ~~Reimbursement candidate finder (pure ranking in domain per DESIGN §8; data fetching in a service). Exposed by the API in Stage 6b.~~ Built in Stage 6b (owner decision D1): `rankCandidates`, `ReviewService.candidates`.
- Duplicate check, reimbursed rows (owner decision, Stage 5a walkthrough): rows are kept net of reimbursements, so an already-entered, already-reimbursed purchase no longer matches its alert's amount and the exact-match `possible_duplicate` misses it. Also flag a card append when its tab has a row on the same date whose price equals the alert amount minus a known Venmo reimbursement into that tab (within the 21-day window). Example: alert $72.89, partner's Venmo reimbursement $36.45, sheet row $36.44 → `possible_duplicate`. Share the matching with the candidate finder (one pure domain module); update DESIGN §6.

**Done when**: the calcio fixtures become calcio suggestions with the right date, duration and venue (memory hit) or a flagged guess; candidate ranking puts the expected row first for reimbursement test cases; a purchase whose reimbursed (net) row is already in the sheet is flagged `possible_duplicate` (test with the $72.89 / $36.45 / $36.44 case).

## Stage 6 — API
Two PRs: authentication is reviewed on its own, and so is the code that writes to the sheet.

## Stage 6a — API skeleton and auth
- Hono app with `@hono/zod-openapi`; local server; Lambda handler wrappers.
- Auth: Google OIDC code flow + PKCE, ID token verification (`jose`), allowlist, session JWT cookie, `requirePerm()` middleware, CSRF header check, test-mode auth bypass (only when `NODE_ENV=test`).
- Endpoints: `health`, `auth/*`, `me`.
- `pnpm gen:openapi` → `openapi.json` → `packages/api-client` types; CI staleness check.
- Tests: authz matrix (no session / not allowlisted / read-only / write), CSRF, session expiry.

**Prerequisites**: `LOGIN_OAUTH_CLIENT_ID/SECRET` (SETUP §2, web client), `SESSION_JWT_SECRET`; at least one user added with `pnpm users:add`.

**Done when**: signing in locally works for an allowlisted user, a non-allowlisted account gets the 403 page, and CI fails on stale generated client types.

*Built; notes for later stages:* Built before 5c, which waits for Bedrock access and which 6a doesn't depend on (owner decision D0). Owner decisions: until the web app exists, local sign-in runs against the API alone with `APP_BASE_URL=http://localhost:8787` (its callback URI added to the web OAuth client) and a dev-only placeholder page at `/` (D1); sign-in events log the verified email, a documented exception to CLAUDE.md rule 8 (D2; an unverified email is refused without logging it, from the review); test-mode sign-in is `POST /api/auth/test-login`, mounted only with `NODE_ENV=test`, refused by the Lambda, not in the spec (D3); the sync Lambda handler waits for 6b (D4). Additions: OIDC `nonce`; refusing emails Google hasn't verified; `prompt=select_account`; `UsersRepo.recordLogin` (conditional, so signing in never re-creates a removed user); `loadApiConfig` (the API validates only its own keys); `APP_BASE_URL` must be a bare origin; `Cache-Control: no-store` and secure headers; the local server binds to 127.0.0.1; Swagger UI and `/api/openapi.json` (read). Deviations: logs are the API's own JSON lines, not pino yet (Stage 9); the generated spec and types live in `packages/api-client/src/generated/` and are committed; staleness fails `pnpm test` as well as the CI step; `openapi-typescript` 7.13.0 declares TypeScript ^5 (there's no newer release) but generates correctly under TypeScript 6. Verified at the end of the PR: the owner's real Google sign-in in Chrome or Firefox (allowlisted account signed in, a non-allowlisted account got the 403 page, `users:remove` → 401 on the next request) and the CI staleness step on Linux. Unverified: Safari and `Secure` cookies on `http://localhost` (use Chrome or Firefox locally); the Lambda handler behind a real API Gateway (Stage 9). The Lambda refuses any `NODE_ENV` but `production`.
- 6b: add `lambda/sync.ts`, which needs the sync wiring moved out of `scripts/lib/sync-wiring.ts` into a package `apps/api` may import (D4); extend `API_CONFIG_KEYS` with what the new endpoints need (Gmail for trash, Sheets for publishing and candidates); state-changing endpoints get the CSRF check for free (`/api/*`). Use `requirePerm` from `apps/api/src/middleware/session.ts` and run `pnpm gen:openapi` after adding routes.
- 7a: switch `APP_BASE_URL` back to `http://localhost:5173` in `.env` and `.env.example`, and drop the placeholder page at `/` in `apps/api/src/server.ts` (the web app serves `/`). The client sends `X-Requested-With: budget-helper` on every non-GET request and treats a 401 as "sign in again" (`/api/auth/google/start`).
- 7b: e2e signs in with `POST /api/auth/test-login` against a server started with `NODE_ENV=test`.

## Stage 6b — Endpoints and publishing
- The remaining endpoints per ARCHITECTURE §5 (suggestions, candidates, emails, sync, meta, rules).
- `PublishService` per §6.3 (locks, resume, header check, safe adjust, memory update, trash rules); `POST /sync` runs async (local: in-process background; AWS: async Lambda invoke).
- Tests: version conflicts, publish resume after a simulated crash, no double append, adjust with row moved, trash only when every linked suggestion is resolved.

**Prerequisites**: the dev spreadsheet shared with the service account (Stage 4).

**Done when**: approving through the API writes the expected row to the **dev sheet** exactly once, even after a simulated crash mid-publish; edit, reject and retry respect `version`.

*Built; notes for later stages:* Owner decisions: the reimbursement candidate ranking was pulled forward from 5c (D1, `packages/domain/src/candidates.ts`); a server-side `POST /suggestions/{id}/pick-row` reads the row and sets the snapshot, and edits can't set one (D2); approve and retry publish inside the request ([ADR-0020](adr/0020-publish-in-request-resume-by-retry.md), D3). Changes from the plan found in review: an append resumes only on its own intended row (not "the last 20 rows": an identical neighbouring row would silently drop a purchase); an adjust is refused while another suggestion's adjust of the same row stopped mid-write; pick-row works on `publish_failed` for an adjust not yet written (the way out of `row_moved`); a `publishing` suggestion left by a crash is resumed by retry once its 2-minute lease expires. Additions: `invalid_state`, `sheet_busy`, `rate_limited` error codes; `publishError` codes (`PublishErrorCode`); `SourceEmail.dismissedBy`; Meta `sync-request`; `SYNC_FUNCTION_NAME`; app-services exports its fakes as `testing`; the sync wiring moved to `packages/adapters/src/wiring/`. Verified: `publish.live.test.ts` on the dev copy (a crash after the write landed → one row; a reimbursement subtracted once), which also confirmed single-row reads and the written-row round trip. Verified at the end of the PR: the owner approved a real Venmo suggestion through the API (browser console): exactly one row on the dev sheet, the repeat refused with `version_conflict`, nothing trashed. Its first try answered 500, because publish lock names held the uppercase suggestion ID and `DynamoLeaseLock` accepts only lowercase names (refused before any write; the in-memory fake lock didn't check names, now it does). Not yet verified: `LambdaSyncTrigger` and `lambda/sync.ts` behind real AWS (Stage 9a).
- 5c: candidate ranking is done (`rankCandidates`); the reimbursed-duplicate check should reuse `inCandidateWindow` and the same tokenizing. Calcio memory and the `calcio-team#` memory writes on publish remain (PublishService only writes `merchant#` today).
- 7a: approve/retry answer **200** with the suggestion `published` or `publish_failed` (show `publishError`); `409 sheet_busy` means try again shortly. Offer **Retry** on a `publishing` suggestion whose `updatedAt` is more than 2 minutes old (nothing resumes it automatically). Use `pick-row` for reimbursements (send operations through PATCH/approve without relying on `rowRef`: the server keeps the stored one). "Sync now" handles `429` with `Retry-After`. Raw email comes as JSON `{format, content}`: put `html` into the sandboxed iframe's `srcdoc`.
- 9a: the API Lambda needs `SYNC_FUNCTION_NAME` (it refuses to start without it), `lambda:InvokeFunction` on the sync function, the Gmail/Sheets credentials (it trashes and publishes), and a timeout of about 30 s (publishing runs in the request). The sync Lambda handler is `apps/api/src/lambda/sync.ts` (`{ runId }` from Sync now, nothing from the schedule); `MaximumRetryAttempts: 0` as above.

## Stage 7 — Web app
Two PRs: a usable review loop first, then everything else.

## Stage 7a — Web scaffold and review loop
- Vite + React + Router + TanStack Query + openapi-fetch; pick the UI kit and record an ADR.
- Login page, Inbox, Suggestion editor (schema-driven form, candidate picker), Sync chip.
- Optimistic updates with rollback on `version_conflict`.
- RTL + MSW tests.

**Done when**: locally, in laptop Chrome, you can sign in and approve, edit-then-approve and reject suggestions; in a narrow window the same flows still work (owner decision D1: laptop first, phone as a fallback).

*Built; notes for later stages:* Owner decisions: laptop first, two panes from 768 px, one screen at a time below (D1); shadcn/ui + Tailwind on Radix, components copied in by hand to keep pins ([ADR-0021](adr/0021-shadcn-ui-tailwind.md), D2); buttons for every action and no keyboard shortcuts (moved to Stage 10), no confirmation on Approve, Reject asks for an optional note (D3); Category and Method are **strict picks** from `GET /meta/tabs` (a value not in the list must be replaced before approving). Additions: a "Needs a retry" strip above the inbox (`publish_failed` + Retry, a crashed `publishing` + Retry after 2 minutes), since "Needs attention" is 7b; "Add row" for a suggestion with no operations (unknown card, fallback draft); Save changes without approving; asking before unsaved edits are lost (in-app "Discard your changes?" via `useBlocker`, so `main.tsx` uses a data router; the browser's prompt on reload/close; the in-app dialog isn't shown after Approve with changes or Reject, or while a write is in flight, but the browser's prompt still appears then; owner request from the walkthrough). Sign out with unsaved edits asks too ("Sign out and discard your changes?"; owner request): it doesn't navigate, so the editor reports its unsaved edits to the header through a small context. The editor never adds or removes operations otherwise, because edits keep each adjust's picked row by position (`withStoredRowRefs`), and pick-row is refused while the form has unsaved changes. The form is always editable for a pending suggestion (no separate Edit button). Responses are parsed with the contracts' zod schemas. `pnpm build` also builds the site (`apps/web/dist/site`).
- Follow-up: reading the sheet's Category and Method dropdown lists is item 2 of [Fixes and enhancements before Stage 8](#fixes-and-enhancements-before-stage-8).
- 7b: e2e runs against `pnpm dev:web` + `pnpm dev:api` (`NODE_ENV=test`, `POST /api/auth/test-login`); the email viewer goes in the open suggestion's pane (its `emails` already list the message IDs).

## Stage 7b — Remaining screens and e2e
- Email viewer (sandboxed iframe + CSP, text, headers), Needs attention, History, Rules editor (admin).
- Playwright e2e against the local stack with fakes (`pnpm e2e`).

**Done when**: every screen in ARCHITECTURE §7 exists, and `pnpm e2e` passes (sign-in, approve, edit, reject, reimbursement).

*Owner decisions (plan):* **every email that reaches the budget inbox must be seen in the app**, with the option to dismiss it; the app never decides on its own that an email is done. So Needs attention lists unparsed emails, **"Ignored by the app"** (Venmo requests, statements) and publish failures, and `AUTO_TRASH_IGNORED` is removed (Q-A). Emails sync gave up on are item 3 of [Fixes and enhancements before Stage 8](#fixes-and-enhancements-before-stage-8) (Q-B). Spam isn't read, and stays that way (Q-C: the owner isn't worried about alerts landing in Spam; no Gmail filter either). e2e runs against an in-memory API with synthetic seed data (`apps/api/src/e2e-server.ts`), not the real wiring (D1, ADR-0022), and in CI (D2). Links in a rendered email do nothing when clicked (D3). Everyone with `read` sees the rules and their versions (new `GET /rules/versions`); only `admin` saves (D4). The email viewer sits in the open suggestion's pane and in Needs attention, not a drawer.

*Built; notes for later stages:* nav (Inbox · Needs attention with a count · History · Rules); email viewer (`emailSrcdoc`: `sandbox=""`, CSP first, every element and attribute visited twice, links inert; DESIGN §13); Needs attention (Not recognized, Ignored by the app, the retry strip; Dismiss asks first); History (published, rejected, dismissed emails; the interaction log with "what changed" on every open suggestion); Rules (versions for all, Save for admins, "changed meanwhile" check since `PUT /rules` has no base version). API additions: `GET /emails?dismissed=`, `GET /rules/versions`. `AUTO_TRASH_IGNORED` removed. Playwright e2e (`pnpm e2e`, 8 specs, own CI job) against `apps/api/src/e2e/` (ADR-0022); it confirmed in Chromium that the email's CSP blocks a tracking pixel.
- Found in review, planned as item 3 part 2 of [Fixes and enhancements before Stage 8](#fixes-and-enhancements-before-stage-8) (owner decision A): the waiting-email list filters dismissed emails out of `byDisposition`, which stops being exact after about 250 dismissals; a sparse `byWaiting` index replaces it.
- Not done: the rules list isn't limited in the query (versions are few and small); two overlapping Dismisses where the first fails show a stale row until the refetch a moment later.
- Stage 9a: bundle Lambdas from their entries (`src/e2e/` and `test-helpers.ts` compile into `apps/api/dist`).

## Fixes and enhancements before Stage 8
Found while verifying Stage 7a. Each is its own branch and PR from an up-to-date `main` (`fix-…` / `feature-…`, `/implement`), after the Stage 7a PR is merged, and done before the Stage 8 dogfooding week starts.

1. **Bug: the app's Category and Method lose their dropdown chip** (`fix-sheet-text-quote`).
   - *What happens:* text cells are written with a leading apostrophe (`textCell` in `packages/domain/src/tabs.ts`, DESIGN §10) so `USER_ENTERED` never turns email text into a formula or a date. Sheets hides the apostrophe in the cell but keeps it as a "forced text" marker: it shows in the formula bar (`'Venmo`), and the spending tabs' **Table** Dropdown columns (Category, Method) don't take such an entry as a dropdown choice, so the row has no chip color.
   - *Why the tests didn't catch it:* the API reports the value without the apostrophe (`userEnteredValue`, `effectiveValue` and `formattedValue` are all plain), so the 6b live round trip passed.
   - *Fix (owner decision: option A):* prefix the apostrophe only where Sheets would otherwise change the text. Checked on the value after `trimStart()` (rows are trimmed already, but `textCell` is exported), the triggers are:
     - it starts with `=`, `+`, `-` or `@` (a formula);
     - it starts with `'` (Sheets would eat the original apostrophe: `'Tis` must still become `''Tis`);
     - it starts with `#` (`#N/A`, `#REF!`… become error values);
     - it contains any Unicode number character (`\p{N}`, so `１２`, `٣` and `½` count as well as `0-9`), which covers numbers, dates, times, percent and currency (`1e5`, `5%`, `$5`, `3/4`, `Mar 5`, `1-1`, `3pm`);
     - it is `TRUE` or `FALSE` (trimmed, any case).

     Deliberately left unprefixed, because Sheets keeps them as text: plain words, `$x`, `%`, `Jan`, `noon`, `yes`. Don't widen the set without a reason. Everything else is written as is. One write per row, as now; formula, date and error protection unchanged with these triggers. Update DESIGN §10 and ARCHITECTURE §3.
   - *Tests:* `textCell` cases: plain words unprefixed; each trigger prefixed, including `'Tis` → `''Tis`, `#N/A`, a full-width digit, ` true` and ` =1` with a leading space; empty stays empty. The live test also writes a plain word and an `=…` value. The marker isn't visible through the API, so confirm it on the dev sheet by eye: no `'` in the formula bar and the chip colored for a new row's Category and Method. Also check one full-width digit value, to see whether Sheets would have parsed it.
   - *Open question:* do any dropdown options contain a digit? Under option A those keep the apostrophe and lose their chip. If some do, the cleaner rule is "a Category or Method that exactly matches one of the tab's dropdown options is never prefixed", which needs item 2's lists, so item 2 would land first. *Answered:* on the dev copy, none of the 82 options (both spending tabs, Category and Method, all `ONE_OF_LIST`) contains a digit or any other trigger, so option A is enough and item 2 needn't land first. Re-check on the real sheet at cut-over (Stage 8 step 3).
   - The rows already written keep their marker: re-pick their Category/Method from the dropdown (dev sheet only so far).
   - *Built* (`fix-sheet-text-quote`): `textCell` as above; unit cases per trigger, `rowToSheetValues` and the adapter's `writeRow`/`writeCell` write plain words unprefixed; the live Sheets test also writes plain words with `writeCell` and reads them back as text. The by-eye chip check is in LOCAL_DEV "Live Google tests". The full-width digit question (and, from the review, full-width `＝ ＋ ＠ ＃`, `ＴＲＵＥ`, `−`) was answered on a throwaway dev tab: Sheets keeps them all as text, so the triggers stay as they are (DESIGN §10).
2. **Enhancement: Category and Method lists from the sheet's dropdowns** (`feature-…-sheet-dropdowns`; owner request, Stage 7a).
   - Today `GET /meta/tabs` (and the AI's category list, and the `new_category` warning) use the values found in the tab's last 500 rows, so an option you've never used doesn't appear in the editor.
   - Both spending tabs are Sheets **Tables** whose Category and Method columns have column type `DROPDOWN` with a `ONE_OF_LIST` rule (found in Stage 7a: `spreadsheets.get` → `sheets.tables[].columnProperties[].dataValidationRule`; the cells themselves carry no data validation, and there's no conditional formatting). Read those lists, keep the 6 h Meta vocab cache, and fall back to the recent-rows values, never fail, if a tab has no such Table column or the column's rule is any other type (e.g. `ONE_OF_RANGE`, a list kept in another range).
   - The editor's strict pick and `new_category` then match exactly what the sheet's dropdown accepts.
3. **Bug: an email sync gave up on is never shown, and Needs attention can lose track of a waiting email** (`fix-needs-attention-emails`; owner decisions Q-B and A, Stage 7b). Two parts, one branch, both about what Needs attention lists.

   **Part 1: emails sync gave up on.**
   - *What happens:* a message that fails to be fetched or stored in 3 runs over at least 24 h is given up on (ARCHITECTURE §6.2 failure policy) so one poison message can't freeze the cursor. Afterwards it exists only as one `sync.message.gave_up` log line and in the cursor's `lastError`, which the next run overwrites: the owner never sees it in the app. Owner rule (Stage 7b): **every email that reaches the budget inbox must be seen in the app**, with the option to act on it or dismiss it.
   - *Fix:* when sync gives up on a message, record it durably (message ID, when it was given up, the failure's code; no content, no address), e.g. a capped list in Meta or a placeholder record; pick the storage in the plan. Needs attention gets a "Couldn't be read" section listing them, with a link that opens the message in Gmail and a Dismiss that trashes it (best effort; the message may be gone) and removes it from the list. Recording it must never stop the cursor from advancing.
   - *Tests:* giving up records the entry once (a message that keeps failing isn't added twice); the cursor still advances; the list endpoint and dismiss (version or condition checked, `write` permission); the web section and dismiss flow.
   - Touches sync and stored data: reviewed as data-safety commits.

   **Part 2: an exact list of the emails still waiting (owner decision: option A, a sparse index).**
   - *What happens:* `GET /emails?dismissed=false` reads the `byDisposition` index newest first and filters out dismissed emails, at most 5 queries (about 250 emails) per request (Stage 7b, ARCHITECTURE §4). Dismissed emails stay in that index forever, so once about 250 of them sit ahead of the next waiting one, a request returns no emails and a cursor. The screen then says "None in the latest emails. Load more…" instead of "No unrecognized emails.", and an older email still waiting is hidden behind "Load more" and missing from the nav count. That breaks the owner rule that every email is seen. Expected after roughly 250 dismissals of one disposition (months of use), so it doesn't affect the Stage 8 week, but fix it before.
   - *Example:* a year in, 300 dismissed "Your receipt from…" emails, and one unrecognized email from last spring not dismissed yet: it shows nowhere until "Load more" is clicked twice, and the badge doesn't count it.
   - *Fix:* a sparse GSI, e.g. `byWaiting` (PK `waiting` S, SK `internalDate` N), holding only the emails that still need the owner. `waiting` is a **storage-only attribute derived in the repository**, not set by callers: `DynamoEmailsRepo`'s `to()` writes `waiting = disposition` when the disposition is `unparsed` or `ignored` and `dismissedAt` is absent, and omits it otherwise; `from()` strips it (the existing `extraAttrs` parameter), so `SourceEmail` (a strict schema) doesn't change. Every write (`create`, and `update`, which is a full versioned put: dismiss, trash, sync linking) then keeps the index right with no per-caller code; a call-site attribute would be dropped by the next full put. `GET /emails?dismissed=false` (and the count) read `byWaiting`, so they are exact and cheap however long the history; `dismissed=true` and the unfiltered listing keep `byDisposition`. The gave-up entries of part 1 can use the same index if they are stored as email records, so pick part 1's storage with this in mind.
   - *Data:* the index goes into `packages/adapters/src/dynamo/tables.ts` (CDK and local share it). Locally the existing `SourceEmails` table needs the GSI added: `pnpm db:create-tables` leaves existing tables alone today, so teach it (`createTables`) to add missing GSIs from `TABLES` idempotently (`UpdateTable`), which keeps local tables from drifting. Then a data migration (ADR-0015, `scripts/migrations/`) re-puts every stored `unparsed` / `ignored` email without `dismissedAt` through `repo.update(email, email.version)`, which derives `waiting`. Each write is versioned: on `VersionConflictError` it re-reads and skips the email if it is now dismissed (a Dismiss racing the backfill must never bring an email back). **Order:** the repo code that derives and strips `waiting` ships with or before the migration and the read switch, never after (an unknown stored attribute fails `fromItem`); the GSI exists before the read switch. Prod tables are created fresh in Stage 9, so the migration only matters locally. No schema-version bump although `scripts/migrations/README.md` says to bump with each migration: the stored shape of `SourceEmail` doesn't change (the attribute is derived), so the ADR for this decision (sparse GSI over moving dismissed emails to their own disposition) records the exception. The migration and the index are data-safety changes: reviewed as such.
   - *Tests:* the repo (create sets `waiting`; dismiss removes it; **trashing or any other update of a waiting email keeps it in `byWaiting`**; the list skips dismissed emails however many there are; paging; `waiting` never appears on a returned email); `FakeEmails` (`packages/app-services/src/testing/fakes.ts`) models the same exact waiting list, since it backs the service tests and the e2e API; `db:create-tables` adds the GSI to an existing table and is idempotent; the migration (idempotent, skips dismissed, an email dismissed concurrently with the backfill stays dismissed and out of the index); the API `dismissed=false` path; the web count with a long dismissed history.
4. **Feature: "Ask partner" flag on a suggestion** (`feature-1-ask-partner`; owner request, Stage 7b).
   - *Why:* the owner reviews everything, but often doesn't know the description for a partner purchase (e.g. a card alert for `SQ *BLUE BOTTLE $38.12`). They want to mark it and have the partner see only the marked ones.
   - *Proposal (settle in the feature's plan):* a pending suggestion can be flagged "Ask partner" with an optional question; the card keeps a badge and stays pending; the inbox gets a filter chip "Ask partner (N)" listing only flagged ones; the partner edits and approves, or clicks "Done" to clear the flag and hand it back. Flag and unflag are recorded as Interactions.
   - *Decide in the plan:* one fixed label or user-named labels; whether approving clears the flag; whether the partner may approve or only edit and hand back; adding her account (`pnpm users:add` with `read,write`).
   - Adds a field to the stored Suggestion, so a schema version bump and a migration (ADR-0015). The partner can only reach the app on the owner's laptop until Stage 9, but it's built before then so it's ready.

## Stage 8 — Local dogfooding and cut-over
Mostly an operational checklist, not a PR. The only code is the optional `memory:backfill` (a small PR if wanted); `sync:init --from-now` lands in Stage 5a.
1. Run for about a week against the **dev sheet**, trash disabled. Compare to what you'd have typed and refine the parsing rules.
2. Cut-over: record the inbox's current `historyId` as the starting cursor (`pnpm sync:init --from-now`) so already-entered emails aren't re-suggested; clear trash-able backlog manually.
3. Point `BUDGET_SPREADSHEET_ID` at the real sheet, set `GMAIL_TRASH_ENABLED=true`, and keep running locally. First confirm that no Category or Method dropdown option on the real sheet contains a digit or starts with `= + - @ ' #` (those would be written with the forced-text apostrophe and lose their chip; `fix-sheet-text-quote`), and that the first approved row there shows its chips.
4. Optional: `pnpm memory:backfill` matches alerts still in Trash (≤30 days) to existing sheet rows by date + amount to seed merchant memory.

## Stage 9 — AWS deployment
Two PRs: the infrastructure is reviewed (and diffed) before anything is deployed automatically. Creating cloud resources is hard to undo, so each step is small and the owner approves every first deploy.

## Stage 9a — Infrastructure as code
- CDK stacks: `Data` (DynamoDB tables from the shared definitions, S3 raw-email bucket with block-public-access + SSE + lifecycle), `Api` (Lambda + HTTP API), `Worker` (sync Lambda, reserved concurrency 1, EventBridge Scheduler every 15 min), `Web` (S3 + CloudFront with OAC; `/api/*` behavior → API Gateway; SPA fallback), `Ops` (log retention 30 days, alarms, SNS email, AWS Budget $5).
- **No VPC.** Secrets and private config in SSM (SecureString with the AWS-managed key), read once per cold start.
- Bedrock model access enabled in the chosen region; Bedrock permissions only on the Bedrock-only role (see the 5b notes: the actions the Anthropic Bedrock SDK's endpoint needs, e.g. `bedrock-mantle:*`, as confirmed by the first real call in 5b), scoped to the model where IAM allows.
- CDK assertion tests (no VPC, no public bucket, reserved concurrency, log retention, scoped IAM).
- `Data` stack builds tables with `toCreateTableInput`/`TABLES` from `packages/adapters/src/dynamo/tables.ts` (prod `TABLE_PREFIX`, e.g. `bh-prod-`). Grant the Lambda roles `s3:ListBucket` on the raw-email bucket (plus Get/Put on its objects): without it, S3 answers a missing key with 403 AccessDenied instead of `NoSuchKey`, and `S3BlobStore.get` would throw instead of returning `undefined`. After deploy, verify the S3 blob store with a real put, get, and get of a missing key (only stub-tested in Stage 3), and run `pnpm migrate --env <prod env file>`.
- `Api` Lambda environment (from Stage 6a): `NODE_ENV=production` is required (`loadLambdaConfig` refuses anything else at cold start: `test` would enable test sign-in, `development` would serve Swagger UI and skip the https check), and `APP_BASE_URL` must be the https origin users open, with `<APP_BASE_URL>/api/auth/google/callback` added to the web OAuth client's redirect URIs (SETUP §2.6). The handler is `apps/api/src/lambda/api.ts`.
- Package each Lambda by bundling from its handler entry (esbuild), not by shipping `apps/api/dist/`: `tsc -b` also compiles `src/e2e/` (the e2e API, ADR-0022) and `src/test-helpers.ts` there, which must never be deployed (from the Stage 7b review).

**Prerequisites**: AWS account with the `budget-helper` profile, CDK bootstrapped in the region, the $5 budget alarm (SETUP §4).

**Done when**: `cdk synth` is clean, the owner reviews `cdk diff`, and a manual `cdk deploy` from the owner's machine brings the app up at the CloudFront URL.

## Stage 9b — Deploy pipeline and domain
- GitHub Actions deploy job using GitHub OIDC → an AWS role (no long-lived keys); manual approval for prod.
- Custom domain: ACM cert in `us-east-1`; DNS validation CNAME and subdomain CNAME → CloudFront at Porkbun.
- Google OAuth web client: add the production redirect URI.
- [DEPLOY.md](DEPLOY.md) completed with exact steps.

**Prerequisites**: DNS access at Porkbun; GitHub environment with required reviewers.

**Done when**: a merge to `main` deploys through Actions after the owner's approval, and the app is reachable at the custom domain with sign-in working.

## Stage 10 — v1.1 candidates (not committed)
- Admin UI for users.
- Inbox keyboard shortcuts (`a` approve, `e` edit, `r` reject, `j`/`k` move), if still wanted after using the buttons (owner decision, Stage 7a).
- Gmail push (watch → Pub/Sub → endpoint) if polling latency ever matters.
- Workload Identity Federation (AWS → GCP) instead of a service-account key.
- Edit-rate metrics per field (how often the AI's description/category gets changed).
- More tabs (earnings, groceries detail, etc.).
