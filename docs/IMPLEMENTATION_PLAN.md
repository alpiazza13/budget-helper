# Budget Helper — Implementation Plan

Built in stages. **Each stage ends with**: `pnpm typecheck && pnpm lint && pnpm test` green, gitleaks clean, docs updated (including any new ADR), and a short "Stage N done" entry in [CHANGELOG.md](../CHANGELOG.md). Hand one stage at a time to Claude Code, and point it at [CLAUDE.md](../CLAUDE.md), [DESIGN.md](DESIGN.md) and [ARCHITECTURE.md](ARCHITECTURE.md).

Stages 0–8 run **entirely locally**. AWS starts in Stage 9.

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

## Stage 4 — Google adapters
- ~~`scripts/gmail-authorize.ts`~~: done in Stage 2 (needed to capture fixtures); writes the refresh token into `.env`. Before sync relies on it, move the OAuth app to *In production* (SETUP §2) so the token stops expiring after ~7 days, and re-authorize.
- Gmail adapter: `history.list` paging, 404 fallback to `messages.list(q, after:)`, `messages.get(full)` → MIME decode (HTML, text, headers), `trash` guarded by `GMAIL_TRASH_ENABLED`.
- Sheets adapter (service account): `readHeader`, `readRows(range)`, `findNextEmptyRow` (column A), `writeRow(A:F)` with `USER_ENTERED`, `writeCell`, category vocab reader (distinct C from the last 500 rows).
- Unit tests with recorded responses; live tests against the **dev spreadsheet** behind `LIVE_TESTS=1`.
- Live-test assertions for Stage 1 assumptions: text written with a leading apostrophe (`'=1+1`, `'3/4`, `''Tis`) reads back as exactly `=1+1`, `3/4`, `'Tis`; a hand-typed `11/17` period reads back as `11/17` via the `FORMATTED_VALUE` render (ARCHITECTURE §3).

## Stage 5 — Suggestion engine and sync (CLI end-to-end)
- Ingest filter (PARSERS.md step 1): `INGEST_SENDERS`, plus messages from `SELF_EMAILS` that are a forward of an allowlisted sender (Target, Venmo) or match `CALCIO_SUBJECT_REGEX`. Use `unwrapForwarded` to read the inner sender.
- Venmo dedupe lookup tries the key's date ±1 day (DESIGN §8). Consider using the direct copies' `To:` address as stronger evidence of the account owner than "direct ⇒ `VENMO_DIRECT_OWNER`" (open question Q1); `MessageView` doesn't expose `to` yet.
- `SuggesterPort` + `BedrockSuggester` (Converse API, forced tool use, zod-validated, one retry) + `FakeSuggester` (deterministic, for tests and offline dev).
- Prompt builder: active rules + tab schema + vocab + ~50 recent rows + memory hits + event JSON. Prompts live in `packages/adapters/src/bedrock/prompts/` as versioned templates.
- Redaction for the fallback path; the amount-appears-in-text check; the calcio notes-overlap check.
- Calcio: date resolution in NY time; team→venue memory bootstrapped from existing calcio rows.
- Reimbursement candidate finder (pure ranking in domain; data fetching in service).
- `SyncService` per ARCHITECTURE §6.2; `pnpm sync` CLI prints a run summary; `pnpm sync:watch` repeats every 15 min.
- Seed: `pnpm rules:set ./my-rules.md` (rules text stays out of git: it lives in the DB, and the local file is gitignored).
- `pnpm eval` script (see ARCHITECTURE §10).

**Done when**: `pnpm sync` against the real inbox (trash disabled) creates sensible pending suggestions in local DynamoDB, and re-running it creates no duplicates.

## Stage 6 — API
- Hono app with `@hono/zod-openapi`; local server; Lambda handler wrappers.
- Auth: Google OIDC code flow + PKCE, ID token verification (`jose`), allowlist, session JWT cookie, `requirePerm()` middleware, CSRF header check, test-mode auth bypass (only when `NODE_ENV=test`).
- Endpoints per ARCHITECTURE §5; `PublishService` per §6.3 (locks, resume, header check, safe adjust, memory update, trash rules); `POST /sync` runs async (local: in-process background; AWS: async Lambda invoke).
- `pnpm gen:openapi` → `openapi.json` → `packages/api-client` types; CI staleness check.
- Tests: authz matrix (no session / not allowlisted / read-only / write), version conflicts, publish resume after a simulated crash, adjust with row moved.

## Stage 7 — Web app
- Vite + React + Router + TanStack Query + openapi-fetch; pick the UI kit and record an ADR.
- Login page, Inbox, Suggestion editor (schema-driven form, candidate picker), Email viewer (sandboxed iframe + CSP, text, headers), Needs attention, History, Sync chip, Rules editor (admin).
- Optimistic updates with rollback on `version_conflict`.
- RTL + MSW tests; Playwright e2e against the local stack with fakes (`pnpm e2e`).

## Stage 8 — Local dogfooding and cut-over
1. Run for about a week against the **dev sheet**, trash disabled. Compare to what you'd have typed and refine the parsing rules.
2. Cut-over: record the inbox's current `historyId` as the starting cursor (`pnpm sync:init --from-now`) so already-entered emails aren't re-suggested; clear trash-able backlog manually.
3. Point `BUDGET_SPREADSHEET_ID` at the real sheet, set `GMAIL_TRASH_ENABLED=true`, and keep running locally.
4. Optional: `pnpm memory:backfill` matches alerts still in Trash (≤30 days) to existing sheet rows by date + amount to seed merchant memory.

## Stage 9 — AWS deployment
- CDK stacks: `Data` (DynamoDB tables from the shared definitions, S3 raw-email bucket with block-public-access + SSE + lifecycle), `Api` (Lambda + HTTP API), `Worker` (sync Lambda, reserved concurrency 1, EventBridge Scheduler every 15 min), `Web` (S3 + CloudFront with OAC; `/api/*` behavior → API Gateway; SPA fallback), `Ops` (log retention 30 days, alarms, SNS email, AWS Budget $5).
- **No VPC.** Secrets and private config in SSM (SecureString with the AWS-managed key), read once per cold start.
- Bedrock model access enabled in the chosen region; IAM scoped to `bedrock:InvokeModel` on that model ID only.
- Custom domain: ACM cert in `us-east-1`; DNS validation CNAME and subdomain CNAME → CloudFront at Porkbun.
- GitHub Actions deploy job using GitHub OIDC → an AWS role (no long-lived keys); manual approval for prod.
- Google OAuth web client: add the production redirect URI.
- [DEPLOY.md](DEPLOY.md) completed with exact steps.

## Stage 10 — v1.1 candidates (not committed)
- Admin UI for users.
- Gmail push (watch → Pub/Sub → endpoint) if polling latency ever matters.
- Workload Identity Federation (AWS → GCP) instead of a service-account key.
- Edit-rate metrics per field (how often the AI's description/category gets changed).
- More tabs (earnings, groceries detail, etc.).
- Auto-trash for rule-ignored emails (Q6).
