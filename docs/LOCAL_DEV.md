# Local development

## Prerequisites
| Tool | Version | Install |
|---|---|---|
| Node | 24 LTS (`.nvmrc`; matches Lambda `nodejs24.x`) | `brew install fnm`, add `eval "$(fnm env --use-on-cd --shell zsh)"` to `~/.zshrc`, then `fnm install` in the repo |
| pnpm | pinned by `packageManager` in `package.json` | `corepack enable` (ships with Node 24; no global pnpm) |
| gitleaks | 8.x | `brew install gitleaks` (the pre-commit hook refuses to run without it) |
| Docker | with Compose v2 | Docker Desktop |

Then `pnpm install && pnpm hooks:install`. `pnpm install` fails on the wrong Node major (`engineStrict`). See [ADR-0013](adr/0013-toolchain.md).

## Local database
Everything about the local DynamoDB lives here. What to do when something breaks (stuck lock, `SchemaVersionError`) is in [RUNBOOK](RUNBOOK.md); the AWS database is in [DEPLOY](DEPLOY.md); the design (tables, versions, leases) is in [ARCHITECTURE §4](ARCHITECTURE.md#4-data-model-dynamodb-on-demand) and [ADR-0015](adr/0015-schema-versions-and-migrations.md).

**First run**
```bash
docker compose up -d                                       # DynamoDB Local on :8000
pnpm db:create-tables                                      # creates the 7 bh-dev-* tables (safe to re-run: existing ones say "exists", or "updated" when an index was added)
pnpm users:add you@example.com --perms read,write,admin   # allowlist yourself (needed to sign in from Stage 6)
```
No AWS account is needed: with `DYNAMODB_ENDPOINT` set, the app uses dummy credentials for DynamoDB Local and ignores `AWS_PROFILE`. Tables are named `TABLE_PREFIX` + table (`bh-dev-Users`, …).

**Start, stop, and where the data lives**
- `docker compose up -d` starts it; `docker compose stop` stops it. Data is kept in the `dynamodb-data` Docker volume, so it survives restarts and reboots.
- `pnpm db:reset --yes` deletes and recreates the tables of the `--env` file's `TABLE_PREFIX` (default `.env`: `bh-dev-*`; never run it with `.env.prod-local`, whose tables hold the real sheet's suggestions, cursor and users): all local data is lost, including your user (re-run `users:add`). It refuses without `--yes` and refuses any non-localhost endpoint. Raw email files in `.data/blobs/` are not touched.
- `docker compose down -v` also deletes the volume, wiping everything, including tables. Rarely what you want; prefer `db:reset`.

**Look at the data**
```bash
docker compose --profile admin up -d   # dynamodb-admin UI at http://localhost:8001
docker compose stop dynamodb-admin     # stop just the UI when done
```
Browse and edit items in each table. Every item has a `schemaVersion`; Meta items are keyed `sync#gmail`, `vocab#<tab>` (each tab's Category and Method lists, cached 6 h: delete it to make a new dropdown option show at once), `migration#<id>` and `lock#<name>`. Editing items by hand bypasses validation: a malformed item makes the app refuse to read it.

**Data commands**: `db:create-tables`, `db:reset`, `migrate`, `users:*`, `meta:unlock` (one-liners in [Useful commands](#useful-commands)).
- They take `--env <file>` (default `.env`) and need only the AWS/data keys from it (`AWS_REGION`, `AWS_PROFILE`, `DYNAMODB_ENDPOINT`, `TABLE_PREFIX`, `BLOB_*`), so they work before Google login, Sheets or the AI are configured.
- Each first prints what it is about to touch, e.g. `(tables bh-dev-* on http://localhost:8000)`. Check that line before anything destructive.
- `db:create-tables` and `db:reset` only ever run against localhost; AWS tables are created by CDK.

**Tests and DynamoDB Local**
- `pnpm test` runs the DynamoDB integration tests when DynamoDB Local is up. Otherwise it skips them and prints `⚠ DynamoDB Local not reachable … SKIPPED`, and the rest still passes. No notice means they ran.
- Each test file creates its own `bhtest-<id>-*` tables and deletes them afterwards; your `bh-dev-*` data is never touched.
- Leftover `bhtest-*` tables mean a test run was interrupted (Ctrl-C, crash). They're harmless; delete them in the admin UI if you like.
- `DYNAMODB_TESTS=required pnpm test` fails instead of skipping (CI sets this). `DYNAMODB_TEST_ENDPOINT` points the tests at another local port (default `http://localhost:8000`); non-localhost values are refused.

## Daily loop
```bash
docker compose up -d        # DynamoDB Local on :8000 (see Local database)
pnpm dev                    # api (:8787, watch) + web (:5173, HMR); open http://localhost:5173 (web passes /api → api)
pnpm sync                   # one sync run; prints a summary
pnpm sync:watch             # sync every 15 min in the foreground
```

## Sync (budget inbox → local suggestions)
Reads the real budget inbox (`GMAIL_RESOLVE_ACTION=none` or `label`, never `trash`: see [Safety defaults](#safety-defaults-keep-them)), reads the dev sheet (for the duplicate check and the AI's examples), and writes emails and suggestions to local DynamoDB and `.data/blobs/`. **Every** inbox email is stored (not Spam, Trash, drafts or mail the inbox sent; [ADR-0018](adr/0018-store-every-inbox-email.md)); ones no parser handles get the AI fallback with `SUGGESTER=anthropic` (a `fallback` suggestion, or `unparsed` in Needs attention).
```bash
pnpm sync:init --since 2026-11-01   # first time: process mail received since then (Trash and label:processed excluded)
#   or: pnpm sync:init --from-now   # skip everything already in the inbox (cut-over, Stage 8)
pnpm sync                           # one run, then a summary of counts
pnpm sync --verbose                 # also one line per stored message (message ID, disposition, counts)
pnpm sync --allow-flood             # one run past the flood breaker (> 500 new messages listed), e.g. a big first --since
pnpm sync:watch                     # a run every 15 minutes until Ctrl-C
```
- Needs the Gmail, Sheets and data keys (`pnpm config:check`); the login keys aren't needed.
- **Suggester**: `SUGGESTER=off` turns all AI off: no AI call is made and no `ANTHROPIC_*` keys are needed. Card and Venmo suggestions are complete except for placeholder description and category (the merchant text or Venmo note, `Uncategorized`), and unparsed emails get no suggestion. Switching to `anthropic` is a one-line change. `SUGGESTER=fake` does exactly the same for dev and tests; the two differ only in the `modelId` recorded on suggestions (`off` vs `fake`). `SUGGESTER=anthropic` calls Claude through Anthropic's API with `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL_ID` (SETUP §4b), US-only; no AWS login is involved. The summary says "N AI call(s) failed" when calls failed after their retry (placeholders used, or the email left in Needs attention); `warn ai.retry code=…` lines show retries and `warn ai.failed code=…` a call that failed for good (e.g. `http_401`: the key), and `--verbose` adds one `ai.call` line per call with token counts and, when the API reports it, where it ran (`inferenceGeo=us`). The startup line says which suggester is in use.
- **Parsing rules** (what the AI follows for descriptions, categories and periods): write them in `my-rules.md` at the repo root (gitignored), then `pnpm rules:set ./my-rules.md`; it stores a new version, and later syncs use it. `pnpm rules:show` shows the active version; `--text` prints it. Write "partner", not her name: the text goes to the AI with every request.
- **Emails already stored aren't re-processed**: unparsed emails stored before you switched to `SUGGESTER=anthropic` keep no suggestion. To run the AI over them, use the clean slate below.
- Re-running is safe: stored messages are skipped. `sync:init --since <date> --force` re-lists the same mail to check that (it reports "already stored").
- `sync:init` refuses to replace an existing cursor without `--force`.
- **Clean slate** (local only; Gmail and the sheet are untouched):
  ```bash
  pnpm db:reset --yes                     # all local emails, suggestions, the cursor, and your user
  rm -rf .data/blobs/emails               # saved email bodies (db:reset doesn't touch them)
  pnpm users:add <you> --perms read,write,admin   # only needed to sign in (Stage 6+)
  pnpm sync:init --since 2026-11-01 && pnpm sync --verbose
  ```
- **Raw emails** are saved under `.data/blobs/emails/<message-id>/` (gitignored, owner-only permissions): `body.html`, `body.txt` (if the email has one) and `headers.json` (decoded From/To/Subject/Date, thread, labels). The folder name is the message ID shown by `pnpm sync --verbose` and stored in `bh-dev-SourceEmails`. Prefer `body.txt` / `headers.json` in an editor: opening `body.html` in a browser loads its remote images and tracking pixels directly (bypassing Gmail's image proxy), telling the sender it was opened and from which IP.
- Only mail that is **not in Trash** and not labeled `processed` is listed by `sync:init --since` (and after an expired history cursor), so alerts you've already trashed by hand, or the app labeled, won't show up. To try more cases, leave a few new alerts in the inbox.
- Look at the results in the dynamodb-admin UI ([Local database](#local-database)): `bh-dev-Suggestions` and `bh-dev-SourceEmails`.
- Output is IDs, counts and codes only. `sync.would_resolve messageId=…` lines show a linked Venmo copy that would be resolved under `label` or `trash`; `sync.resolved messageId=… action=label` shows one that was.

## Safety defaults (keep them)
- `BUDGET_SPREADSHEET_ID` = **dev copy**.
- `GMAIL_RESOLVE_ACTION=none` (the default in `.env.example`): nothing happens in Gmail; the app logs `would resolve <messageId>` instead. `label` is allowed locally too (CLAUDE.md rule 3, [ADR-0023](adr/0023-resolve-action.md)): finished emails in the **real** inbox get the `processed` label and are marked read, and stay in the inbox; remove the label in Gmail to undo. **Never `trash` in `.env`**; trash is only for the cut-over's `.env.prod-local` ([below](#running-against-the-real-sheet-after-cut-over)).
- **Upgrading from `GMAIL_TRASH_ENABLED`** (item 6 before Stage 8): the old key is refused (`pnpm config:check` says `replaced by GMAIL_RESOLVE_ACTION`). Replace the line with `GMAIL_RESOLVE_ACTION=none`, stop `pnpm dev` / `sync:watch`, and run `pnpm migrate` once (stored emails go to schema version 2; until then the app refuses them with "run pnpm migrate"). `pnpm migrate` and `db:*` work even before `.env` is fixed.
- **Upgrading to the `byWaiting` index** (item 3 before Stage 8, [ADR-0024](adr/0024-waiting-index-and-unreadable-emails.md)): stop `pnpm dev` / `sync:watch`, then run `pnpm db:create-tables` (it adds the index to the existing `bh-dev-SourceEmails` table, keeping its data: `bh-dev-SourceEmails: updated (added index byWaiting)`) **and** `pnpm migrate` (`0002-email-waiting` backfills the emails already waiting). Do both: nothing refuses data that hasn't been migrated, and until it is, emails that were waiting before the upgrade are missing from Needs attention.
- `SUGGESTER=fake` (or `off`) when you're offline or don't want AI charges; suggestions are deterministic placeholders.
- `pnpm eval` reads the dev sheet (read-only) and calls the Anthropic API (about 30 calls plus up to 50 approval cases, about $0.10; it prints the token counts); `pnpm eval --fake` checks the harness for free. Fill in `enrichment.expected.json` next to the fixtures for it to score enrichments (PARSERS.md "Fixtures"); `--show` prints the values for fixture and synthetic cases (for calcio also the AI's lead-in quote). `pnpm eval --only calcio --show` runs just the calcio cases (6 calls, well under a cent).
- Never set `GOOGLE_SDK_NODE_LOGGING`: the Google client libraries would then log full requests and responses, including email content, rows and tab titles (ADR-0016).

## Useful commands
| Command                                                   | What it does                                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck` / `pnpm lint` / `pnpm test`              | the gate every change must pass (`lint` = ESLint incl. dependency boundaries + `prettier --check`)                      |
| `pnpm test:watch`                                         | Vitest watch mode                                                                                                       |
| `LIVE_TESTS=1 pnpm test:live`                             | live Google tests (see [Live Google tests](#live-google-tests)); never part of `pnpm test` or CI                        |
| `pnpm build` / `pnpm format`                              | `tsc -b` all packages, then the site (`pnpm build:web` → `apps/web/dist/site`) / Prettier write (Markdown by hand)     |
| `pnpm config:check [--env <file>]`                        | report which config keys are set / missing / invalid, without printing values. Run this first for any config problem   |
| `pnpm hooks:install`                                      | install the lefthook git hooks                                                                                          |
| `pnpm e2e` / `pnpm e2e:install`                           | Playwright e2e against the e2e API (in-memory fakes, no `.env`; see [End-to-end tests](#end-to-end-tests)) / download its Chromium once |
| `pnpm screenshots`                                        | retake the README screenshots into `docs/screenshots/` from the demo seed (see [Screenshots](#screenshots))              |
| `pnpm db:create-tables`                                   | create DynamoDB Local tables from the shared definitions (existing tables keep their data and only get missing GSIs; then run `pnpm migrate`; localhost only) |
| `pnpm db:reset --yes`                                     | drop + recreate local tables (destroys local data; localhost only)                                                     |
| `pnpm migrate [--dry-run]`                                | run pending data migrations (`scripts/migrations/`, ADR-0015)                                                           |
| `pnpm users:add <email> --perms read,write[,admin]`       | allowlist a user, or change an existing user's permissions                                                              |
| `pnpm users:list` / `pnpm users:remove <email>`           | show / revoke the allowlist                                                                                             |
| `pnpm meta:unlock <name>`                                 | force-release a stuck lease (`sync`, `migrate`, `sheet:<tab>`, `publish:<suggestion id>`)                               |
| `pnpm rules:set <file>` / `pnpm rules:show [--text]`      | store a new parsing-rules version from a file (e.g. `./my-rules.md`) / show the active one (`--text` prints it)         |
| `pnpm sync` / `pnpm sync:watch`                           | one sync run / every 15 min (see [Sync](#sync-budget-inbox--local-suggestions))                                         |
| `pnpm sync:init --from-now` / `--since YYYY-MM-DD`        | set where sync starts: "now" (skip existing mail) or a New York date; `--force` replaces an existing cursor             |
| `pnpm gmail:authorize`                                    | loopback OAuth for the budget inbox; writes `GMAIL_REFRESH_TOKEN` into `.env` (SETUP §3)                                |
| `pnpm fixtures:capture --into <parser-id> --query "<gmail query>" --limit 5` | pull raw samples (incl. Trash, read-only) into gitignored `fixtures-raw/<parser-id>/`; a query starting with `-` needs `--query="-…"` |
| `pnpm fixtures:scrub`                                     | scrub `fixtures-raw/` → `packages/domain/test/fixtures/` (review every file! see PARSERS.md)                            |
| `pnpm dev`                                                | `dev:api` + `dev:web` together with `.env`; open http://localhost:5173 (see [Reviewing in the web app](#reviewing-in-the-web-app)). Takes no `--env`: use `dev:api --env <file>` + `dev:web` instead |
| `pnpm dev:api [--env <file>]`                             | the API alone on http://localhost:8787 (watch mode; see [Signing in locally](#signing-in-locally) and [Through the API directly](#through-the-api-directly)) |
| `pnpm dev:web`                                            | the web app alone on http://localhost:5173 (Vite, hot reload; `/api` goes to `dev:api`, which must be running)          |
| `pnpm gen:openapi`                                        | regenerate `packages/api-client/src/generated/` (`openapi.json` + `schema.ts`); commit them. Run after any route change: `pnpm test` fails while they're stale |
| `pnpm eval [--fake] [--show] [--only enrich\|fallback\|calcio]` | run the Claude suggester over the eval cases and report agreement per field (about $0.10; `--fake` is free)       |
| `pnpm secrets:gitleaks`                                   | regenerate private gitleaks rules after changing `.env`                                                                 |
| `pnpm public:preflight [--terms-file <f>] [--skip-aws] [--keep-images <dir>]` | read-only checks before making the repo public: all GitHub-held history (changes, messages, paths), issue/PR text with edit history and Actions logs against every rule set, images, settings, the deploy role's trust (RUNBOOK "Before making the repo public") |
| `pnpm cdk <synth\|diff\|deploy …> --profile budget-helper` | the AWS CDK app in `infra/` (Stage 9a; needs `pnpm build:web` and `.env.aws` first; see [DEPLOY](DEPLOY.md)) |
| `pnpm ssm:put [--env .env.aws] [--dry-run]`               | write the Lambdas' config from `.env.aws` to SSM (names and create/update/unchanged/delete only, never values; DEPLOY) |
| `pnpm blobs:check [--env .env.aws]`                       | put, read back and miss a test object under `checks/` in the AWS raw-email bucket; prints three booleans (DEPLOY)       |
| `pnpm lambdas:stop\|start\|status [--env .env.aws]`         | stop (reserved concurrency 0; then waits until no sync run holds `lock#sync`), start or show both AWS Lambdas, for a schema-bump deploy (DEPLOY "Releasing") |
| `pnpm deploy:check-migrations [--profile budget-helper]`  | read-only: fails unless every migration in `scripts/migrations/` is recorded on AWS; the deploy job's guard (ADR-0030) |
| `pnpm sheets:lists [--env <file>]`                        | read-only: where each spending tab's Category and Method lists come from (`dropdown`, or the fallback and why) and how many options; how many options would get the forced-text apostrophe and how many `CARD_ROUTES` methods aren't in the Method dropdown. Counts only, never an option, so it's safe on the real sheet |

`rules:*` and `eval` exist since Stage 5b (see [Sync](#sync-budget-inbox--local-suggestions)); `dev:api` and `gen:openapi` since Stage 6a; `dev`, `dev:web` and `build:web` since 7a; `e2e` and `e2e:install` since 7b; `sheets:lists` since item 2 before Stage 8; `cdk`, `ssm:put` and `blobs:check` since Stage 9a; `lambdas:*` and `deploy:check-migrations` since Stage 9b.

**Env files**: `.env` (dev: the dev sheet, `bh-dev-*` tables, resolve `none`), `.env.prod-local` (the real sheet on local tables `bh-local-prod-*`, Stage 8; retired at the AWS cut-over by renaming it `.env.prod-local.retired`, [below](#running-against-the-real-sheet-after-cut-over)) and `.env.aws` (the AWS tables `bh-prod-*` and the source of SSM, Stage 9a). All gitignored; every data command takes `--env` and prints which tables it uses first. `pnpm secrets:gitleaks` reads all three. On the dev copy `sheets:lists` should say `dropdown` for all four lists, with 0 options needing the apostrophe and 0 missing `CARD_ROUTES` methods. For the data commands (`db:*`, `migrate`, `users:*`, `meta:unlock`) and how tests use DynamoDB Local, see [Local database](#local-database).

## Live Google tests
`LIVE_TESTS=1 pnpm test:live` (or `LIVE_TESTS=1` in `.env`) runs `packages/*/src/**/*.live.test.ts` against the real APIs, using the repo's `.env` only (there's no `--env`, and apart from `LIVE_TESTS` itself, variables exported in your shell are ignored). It takes about 10 s. Run it after changing a Google adapter, after Google setup (SETUP §2), or when you suspect Google changed something.
- **Sheets**: aborts unless the spreadsheet title contains `(dev)`. It creates a throwaway tab `bh-live-<id>` in the dev copy, writes and reads test rows there, and deletes the tab at the end. The real tabs are only read (header check, category vocabulary, and that both spending tabs have Category and Method dropdowns). If a run is killed midway, delete the leftover `bh-live-…` tab by hand.
  - The API can't show whether a cell carries the hidden forced-text apostrophe (DESIGN §10), so check by eye after a change to `textCell`: approve a suggestion with `pnpm dev`, then on the dev sheet's new row click Category and Method. The formula bar shows no leading `'`, and both cells show a colored dropdown chip.
- **Publishing** (`publish.live.test.ts`, its own `bh-live-…` tab): `PublishService` over the real Sheets adapter, with a write that lands and then "crashes"; the retry must leave exactly one row, and a reimbursement must be subtracted once. Run just it with `LIVE_TESTS=1 pnpm test:live packages/adapters/src/google/publish.live.test.ts`.
- **Gmail**: read-only against the budget inbox (history, the fallback query, decoding the newest few messages from the known alert senders or you, Trash included; the listing search with and without `-label:processed` over the last 14 days, which must hide nothing while the label doesn't exist). Nothing is labeled or trashed: `GMAIL_RESOLVE_ACTION` is forced to `none`.
- Output shows pass/fail only: no email content, sheet values or tab titles.
- Needs `GMAIL_*`, `INGEST_SENDERS` and `SELF_EMAILS` (to find alerts to decode), `BUDGET_SPREADSHEET_ID`, `TAB_*_TITLE` and the service-account key file (`pnpm config:check`).

## End-to-end tests
`pnpm e2e` drives a real Chromium through the web app ([ADR-0022](adr/0022-e2e-against-in-memory-api.md)). It starts two servers itself and stops them afterwards:
- the **e2e API** (`apps/api/src/e2e/server.ts`, http://127.0.0.1:8788): the real `createApp` (routes, sessions, CSRF, permissions, publishing) over in-memory fakes with a synthetic seed (`apps/api/src/e2e/seed.ts`: 4 pending suggestions, 3 Spending rows, an unrecognized and an ignored email, rules v1, users `owner@example.com` with admin and `reader@example.com` with read). No `.env`, Google, AI, DynamoDB or Docker is involved, and nothing it does reaches your dev sheet or inbox.
- **Vite** on http://localhost:5174, passing `/api` to 8788 (`API_PROXY_TARGET`), so it runs alongside `pnpm dev` on 5173.
- In a worktree, both ports move by 10 per slot (`apps/web/e2e/ports.ts`, [Parallel sessions](#parallel-sessions)), so two sessions' e2e runs never share servers.

The specs (`apps/web/e2e/*.e2e.ts`) reset the API before each test (`POST /__e2e/reset`, on the API's port only), sign in with `POST /api/auth/test-login` (`NODE_ENV=test` only) and check the fake sheet (`GET /__e2e/sheet`). They cover sign-in, approve, edit then approve, reject, reimbursement, the email viewer (sandbox, no remote loads, inert links), Needs attention with Dismiss, and the rules editor for an admin and a reader. About 10 s; one worker.

First time (and after `@playwright/test` is upgraded): `pnpm e2e:install` downloads its Chromium (~100 MB, into `~/Library/Caches/ms-playwright`). If 8788 or 5174 is already serving from an earlier run, it is reused locally (never in CI). A failure leaves a screenshot and a trace under `.data/e2e/results/` (`pnpm --filter @budget-helper/web exec playwright show-trace <trace.zip>`). CI runs it as its own job.

## Screenshots
The README's screenshots (`docs/screenshots/*.png`, issue #47) are taken by `pnpm screenshots`: the e2e setup above, with the API started on a fuller **demo seed** (`E2E_SEED=demo`, `apps/api/src/e2e/demo-seed.ts`: 8 pending suggestions (card purchases, two Venmo payments, one of them a reimbursement, and a calcio log; no MFA rows), a few weeks of sheet rows, the app's default labels, user `you@example.com` without `site_name`, so the public name shows). The script (`apps/web/e2e/screenshots.shots.ts`) signs in, edits, splits and approves a few suggestions on the way, and overwrites the PNGs (1440×900 at 2×, notices hidden). The e2e tests keep their own seed; `pnpm e2e` and CI never run the script.
- **Retake them** after a visible UI change: `pnpm screenshots` (about 5 s), then look at every image before committing. Images escape the secret scan, so check by eye that only placeholder names and `example.com` addresses appear; the seed uses only the scrubber's placeholders (First Last, Partner Name, Friend One…).
- Dates are relative to the run ("today"), so a retake changes every image even without a UI change; commit them only when the UI changed.
- It never reuses a running server (one left by `pnpm e2e` has the tests' seed): stop it first if the ports are taken.
- To add a shot: a step and a `shot(page, '<nn-name>')` in the script, demo data in `demo-seed.ts` if needed, and a line in the README.

## Git hooks and secret scanning
- **pre-commit**: gitleaks scans the staged changes, then `pnpm typecheck` runs (incremental, about a second; it checks the whole working tree, so unstaged type errors also block the commit), then lint-staged runs Prettier on staged files. Lint and tests stay in CI and the `pnpm typecheck && pnpm lint && pnpm test` gate.
- **commit-msg**: gitleaks scans the commit message (private values are banned there too).
- Both use `.gitleaks.private.toml` (gitignored) = the default gitleaks rules + rules for your private values and credentials: partner names (full and each name, accent-aware), owner names, the partner tab title, `PARTNER_REVIEW_LABEL`, `PARTNER_TAB_LABEL` and `APP_NAME` (each whole value; the defaults `Ask partner`, `Partner spending` and `Budget Helper` are allowed), `MFA_MONEY_OWES_HEADERS` (each header, and each name in them of three letters or more), card last-4s from `CARD_ROUTES`, `SELF_EMAILS`, `GMAIL_ACCOUNT`, `BUDGET_SPREADSHEET_ID*`, and the OAuth client secrets, Gmail refresh token and session JWT secret. `pnpm secrets:gitleaks` reads `.env` and every `.env.*` file except `.env.example` (e.g. `.env.prod-local`). Placeholders from `.env.example` (`1111`, `you@example.com`, …) are allowed.
- **Fails closed**: if any of those env files exists and `.gitleaks.private.toml` is missing or older than it, the commit is blocked until you run `pnpm secrets:gitleaks`. With no env file at all, the hook warns and uses the default rules only.
- Output is only the rule id, file and line, never the value or the surrounding line (which could hold other private values). Don't bypass with `--no-verify`; remove the value and refer to "partner" / placeholders instead.
- **Card last-4 that looks like a year** (19xx/20xx): `pnpm secrets:gitleaks` warns, because that rule will also match the year in dates. Write such dates differently in tracked files (e.g. `M/D/YY`) until an allowlist option is needed.
- **Not scanned**: the private config extends gitleaks' default config, so its global path allowlist (lockfiles, images such as `.svg`, …) also applies to the private rules. Don't put private values in those files.
- CI runs the same scan over the full history, building the private rules from the `PRIVATE_TERMS` repo secret (see SETUP §5), and prints only rule/file/line/commit.

## Working with Claude Code
- `/implement <what>` runs the whole workflow for a stage, feature or bug fix (`.claude/skills/implement/SKILL.md`). `<what>` is free text, e.g. `/implement stage 2`, `/implement the feature in docs/features/zelle.md`, `/implement fix: venmo dates are off by a day`. It reads the docs, finds missing prerequisites, and proposes a plan (for a bug: reproduces it with a failing test first), then waits for your approval. Next it goes through the prerequisites with you: it does the safe local steps itself, tells you exactly what to change for the rest (e.g. a `.env` value), verifies each one without printing values, and waits for your go-ahead. After that it implements on a branch, runs the checks and the `reviewer` agent, opens a PR, and offers a commit-by-commit walkthrough. After the walkthrough (or if you skip it) it gives the verification steps, re-checked against the branch as it is then, and goes through them with you. Saying "let's do stage 2" without the slash also triggers it.
- `/ask <question>` answers questions about the codebase without changing anything (`.claude/skills/ask/SKILL.md`), e.g. `/ask how does sync avoid duplicate rows?`. It reads only the doc sections and code the question needs, answers with `file:line` references and a worked example, and says when the docs and the code disagree. To show behavior it may run a short allowlist of read-only checks (tests, typecheck, lint, config status) or a throwaway script on synthetic data (deleted right after); it runs no other `pnpm` script, never reads real data (local tables, the dev sheet, the inbox) and never calls Gmail, Sheets, AWS or the AI. For a question about data it points you to the command that shows it. If an answer turns up a bug or a change you want, it offers a GitHub issue or `/implement`. Asking a question about the code without the slash also triggers it. Run it in the main folder; it needs no worktree.
- The `reviewer` agent (`.claude/agents/reviewer.md`) can also be run on its own on any branch.
- You can run several `/implement` sessions at once: start each one in the main folder as usual. Each works in its own worktree ([Parallel sessions](#parallel-sessions)).

## Parallel sessions
Each `/implement` does its code work in its own git **worktree**: a second checkout of the repo under `.claude/worktrees/<branch>` (gitignored) with its own branch, sharing the history. The main folder stays on `main`. [ADR-0033](adr/0033-parallel-sessions-in-worktrees.md).

```bash
pnpm worktree:new feature-x        # from the main folder: worktree + branch from origin/main + slot
pnpm worktree:new feature-x --real-ai   # … keeping the main SUGGESTER (default there: fake)
pnpm worktree:env feature-x [--real-ai]  # regenerate its .env from the main one (after changing .env, or to switch AI on)
pnpm worktree:list                 # worktrees, branches and slots (the main folder is slot 0)
pnpm worktree:remove feature-x     # after merging: removes it and the merged local branch
pnpm worktree:remove feature-x --drop-tables   # … and deletes that slot's tables
pnpm devsheet:lock status          # who is writing to the dev sheet (take / release [--force])
```

`worktree:new` gives the worktree a **slot** (1–9) and sets up:
- `.env`: generated from the main `.env`. Same keys, except:
  - `TABLE_PREFIX=bh-dev-wt<n>-` (its own tables)
  - `API_PORT=8787+10n`
  - `GMAIL_RESOLVE_ACTION=none`
  - `SUGGESTER=fake`, unless `--real-ai`: each slot counts its own daily AI limit, so real AI everywhere would multiply it
  
  Don't edit it: change the main `.env`, then run `pnpm worktree:env <branch>`.
- Links to `secrets/` and `.claude/settings.local.json`.
- `pnpm install`.
- Private gitleaks rules covering the main folder's env files too.
- The slot's tables, with the migrations recorded (`pnpm migrate`) and your Users allowlist copied in (users only). To test with data there:
  1. If the task depends on parsing rules, `pnpm rules:set <main folder>/my-rules.md`.
  2. `pnpm sync:init --from-now` (or `--since <date>`), then `pnpm sync`.
- `pnpm eval` ignores `SUGGESTER` (real AI unless `--fake`) and needs the main tables' rules and approved examples. In a worktree, run `pnpm eval --env <main folder>/.env`.

What the sessions still share:

| Shared | How |
|---|---|
| Web app on :5173 | One at a time: Google sign-in only returns there. A second `pnpm dev:web` fails with "Port 5173 is already in use"; stop the other one first. In a worktree, the web app's `/api` goes to that slot's API automatically. |
| e2e (`pnpm e2e`) | Not shared: ports 8788 / 5174 move by 10 per slot. |
| Dev spreadsheet | One writer at a time: `pnpm devsheet:lock take` before live tests or publishing locally, then `release`. |
| Gmail inbox | Read-only from worktrees (`none`). |
| Anthropic API | Same key and Console spending cap. Fake by default in a worktree; with `--real-ai`, that slot has its own daily limit. |

To check a branch yourself: `cd .claude/worktrees/<branch>`, then `pnpm dev` or the usual commands there.

## Signing in locally
Use the real Google login. Needs `LOGIN_OAUTH_CLIENT_ID/SECRET` and `SESSION_JWT_SECRET` in `.env` (SETUP §2.6), and your email in the Users table (`pnpm users:add you@example.com --perms read,write,admin`).

`APP_BASE_URL=http://localhost:5173` in `.env`: the sign-in redirect URI is built from it, and `http://localhost:5173/api/auth/google/callback` must be on the web OAuth client (SETUP §2.6). Then:
```bash
pnpm dev                     # API on :8787 + web app on :5173 (or pnpm dev:api and pnpm dev:web in two terminals)
```
1. Open http://localhost:5173 in **Chrome or Firefox** (the session cookie is `Secure`, which they accept on `http://localhost`; Safari may not) and click **Sign in with Google**.
2. Pick your Google account. You land on the inbox; your email is in the header (on wide windows).
3. An account that isn't allowlisted gets the "No access" page (403). The terminal shows one JSON line per request, plus `auth.login.allowed` / `auth.login.denied` with the signed-in email (DESIGN §13).

Swagger UI is at http://localhost:5173/api/docs (`NODE_ENV=development` only; signed in, since it loads `/api/openapi.json`, which needs `read`). Signing in directly at `:8787` no longer works: Google returns to `APP_BASE_URL`, the web app.

Signing out: the **Sign out** button (`POST /api/auth/logout`; every non-GET request carries `X-Requested-With: budget-helper`: CSRF). Sessions last 12 h; after that the app shows the sign-in page again. With `NODE_ENV=test` only, `POST /api/auth/test-login {"email": …}` signs in an allowlisted user without Google (for e2e tests); the Lambda runs only with `NODE_ENV=production`.

## Reviewing in the web app
`pnpm dev:api` (and so `pnpm dev`) needs what sync needs too (Gmail, Sheets, identity, `SUGGESTER`; `pnpm config:check`), because the API resolves mail (label or trash), writes the **dev sheet** and runs "Sync now" in its own process. Its startup line says `resolve emails: none|label|trash`.

Sign in at http://localhost:5173 (above). The app is built for a laptop window: the pending suggestions are on the left, the open one on the right (narrower than 768 px they're separate screens).
- **Approve** writes the row(s) to the sheet inside the request; a toast says where they went (`Spending row 214`), or why not (`publish_failed`, in plain words; RUNBOOK). The card leaves the list at once and comes back if the API refuses (`version_conflict`: someone changed it, it's reloaded; `sheet_busy`: try again in a moment).
- **Edit then approve**: change any field and click **Approve with changes** (it publishes what's on screen; no need to save first), or **Save changes** to keep the edit on the server without publishing (the button then reads **Approve** again and publishes the saved version). Opening another suggestion, reloading, closing the tab or signing out with unsaved edits asks first. Category and Method are picked from the tab's lists only; a category the AI proposed that isn't in the list must be replaced before approving.
- **Reject** asks for an optional note; the dialog says what will happen to the email in Gmail. Under `GMAIL_RESOLVE_ACTION=none` the API logs `email.would_resolve` instead (approving logs it too, once every suggestion of the email is resolved); under `label` it logs `email.resolved … action=label`.
- **Several rows** (issue #39, [ADR-0031](adr/0031-several-rows-per-suggestion.md)): **+ Add row** under the last row adds another row that copies the last row to add (from a calcio row, only the date and period), with the tab and price left blank to fill in, e.g. to split a purchase across Spending and the partner's tab. **Remove row** removes a row you don't want (not the only row left, nor one with a reimbursement after it). A split of a card or Venmo payment shows "Rows total · email amount", amber when they differ; it doesn't block Approve. The toast names every row written.
- **Reimbursements**: pick the original row from the ranked candidates (or type its row number), then approve. If the original purchase is still pending in the inbox, approve it first and click **Refresh**.
- **Needs a retry** (above the inbox): a failed publish, or a publish that stopped (crash) more than 2 minutes ago, with **Retry**.
- **Show email** (in the open suggestion) shows the source email: HTML (sandboxed; remote images don't load and links do nothing; the address shows when you hover), Text, Headers.
- **Needs attention** (nav, with a count): emails the app couldn't turn into a suggestion, **Not recognized** and **Ignored by the app** (Venmo requests, statements), plus the retry list. Every email waits here until you **Dismiss** it (the dialog says what happens in Gmail: nothing under `none`, the `processed` label under `label`, Trash under `trash`) or, if it belongs in the budget, click **Add to budget**: the row form opens next to the email (date and, when the email shows one amount, price prefilled); approve it and the email is resolved like any other. Couldn't-be-read placeholders have no Add to budget: type the row into the sheet, then dismiss.
- **Ask partner** (item 4 before Stage 8, ADR-0026): on a pending suggestion you don't know, click the flag button (its text is `PARTNER_REVIEW_LABEL` from `.env`, default "Ask partner"; restart `pnpm dev:api` after changing it, then `pnpm secrets:gitleaks`) and type an optional question. The card gets a badge, and the chip above the inbox ("<label> (N)") shows only flagged ones; its URL `http://localhost:5173/?ask=partner` is what the partner bookmarks. The partner fills in the row and approves it, or clicks **Done, submit review** (unsaved edits are saved first) with an optional reply; History shows both. To let the partner sign in: `pnpm users:add <her address> --perms read,write` (her address goes only into the Users table). Until Stage 9 she can only reach the app on your laptop.
- **The MFA money tab** (issue #40, required): `TAB_MFA_MONEY_TITLE` is the tab's title (the same in the dev copy and the real sheet), and `MFA_MONEY_OWES_HEADERS` is a JSON array of row 1's E, F and G headers, copied exactly and in order, e.g. `["Partner Name owes First Last","Friend One owes First Last","Partner Name owes Friend One"]`. `pnpm config:check` says what is wrong with it without showing it. Then `pnpm secrets:gitleaks`. If a header in the sheet changes, change the key too, or publishing to that tab fails with `schema_mismatch: mfa_money`.
- **Grocery stores** (issue #43, optional): `TAB_GROCERY_STORES_TITLE=grocery stores tracked` names the tab listing the stores (one column, header exactly `Store Name`; the app only reads it). The dev copy needs its own copy of that tab. A row described exactly `groceries` then gets Period as a pick from that list ("+ Store not in list…" to type one) and needs a store before it can be approved; sync flags `grocery_store` when the AI's store isn't exactly in the list. A store added to the tab shows within about 25 minutes (15 minutes of server cache, 10 in the browser; reload the page to skip the browser's). Leave the key unset to turn the list off. Not private: no `pnpm secrets:gitleaks` needed.
- **The partner tab's name**: set `PARTNER_TAB_LABEL` (optional, ≤ 40 characters; default "Partner spending") in `.env.prod-local` (and `.env` if you want it in dev) to show e.g. her name instead on cards, in the editor and in History. Then `pnpm secrets:gitleaks` and restart `pnpm dev:api`; reload the page. Only the app's wording changes, not the sheet.
- **The private site name** (issue #46): set `APP_NAME` (optional, ≤ 40 characters) in `.env`, then `pnpm secrets:gitleaks` and restart `pnpm dev:api`. Only users with the `site_name` permission see it, after signing in, in the header and the browser tab: `pnpm users:add <email> --perms read,write[,admin],site_name` (re-running `users:add` replaces the permissions of an existing user). Everyone else sees "Budget Helper". Grant `site_name` in the main folder's tables only once issue #46 is on `main`. New worktrees copy those Users, and code from before it can't read a user with `site_name`, so that user couldn't sign in on an older branch. To go back to older code, first re-run `users:add` without `site_name`.
- **History**: published and rejected suggestions (read-only, with who did what and what changed) and dismissed emails.
- **Rules**: the parsing rules and every version. Admins can edit and save a new version (`pnpm users:add <email> --perms read,write,admin`).
- **Sync now** in the header starts a run (refused within 5 minutes of the last one; the toast says how long to wait).

### Through the API directly
For debugging, or anything the app doesn't do yet (e.g. dismissing an unparsed email until 7b). Swagger UI (`/api/docs`) documents every route, but its "Try it out" can't send the CSRF header, so only GETs work there. In the browser, GETs work in the address bar, e.g. http://localhost:5173/api/suggestions; for POSTs, open the devtools console on the web app and run:
```js
const post = (path, body = {}) =>
  fetch(path, { method: 'POST', headers: { 'X-Requested-With': 'budget-helper', 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => console.log(r.status, await r.json()));
post('/api/suggestions/<id>/approve', { version: 0 });
```
The browser sends the session cookie itself.

**With curl**: sign in as above, then copy the `__Host-session` cookie's value from the browser (devtools → Application/Storage → Cookies → `http://localhost:5173`; it's a credential for 12 h: don't paste it anywhere else) and use curl against the API directly (`localhost:8787`; cookies don't depend on the port). Every non-GET request needs the CSRF header.
```bash
read -rs 'V?session cookie value: '; S="__Host-session=$V"; unset V   # zsh; paste, Enter (kept out of shell history)
H=(-b "$S" -H 'X-Requested-With: budget-helper' -H 'content-type: application/json')
curl -s -b "$S" localhost:8787/api/suggestions | jq '.items[] | {id, version, kind, operations}'   # pending, newest first
curl -s -b "$S" localhost:8787/api/suggestions/<id> | jq                                             # + source emails, history
curl -s "${H[@]}" -d '{"version":0}' localhost:8787/api/suggestions/<id>/approve | jq '{status, opStatus, publishError}'
curl -s "${H[@]}" -d '{"version":0,"note":"did it by hand"}' localhost:8787/api/suggestions/<id>/reject | jq .status
curl -s -b "$S" localhost:8787/api/suggestions/<id>/candidates | jq        # reimbursements: ranked rows per adjust
curl -s "${H[@]}" -d '{"version":0,"opIndex":0,"rowNumber":123}' localhost:8787/api/suggestions/<id>/pick-row | jq .operations
curl -s -b "$S" 'localhost:8787/api/emails?disposition=unparsed' | jq '.items[] | {messageId, subject, version}'
curl -s "${H[@]}" -d '{"version":0}' localhost:8787/api/emails/<messageId>/dismiss | jq '{dismissedAt, resolved}'
curl -s "${H[@]}" -X POST localhost:8787/api/sync; curl -s -b "$S" localhost:8787/api/sync/status | jq
```
- `version` is the suggestion's (or email's) current `version`; a stale one gets `409 version_conflict`.
- Approve answers with the suggestion `published` (look at the dev sheet) or `publish_failed` with `publishError` (RUNBOOK). Under `GMAIL_RESOLVE_ACTION=none` the log shows `email.would_resolve` instead.
- "Sync now" runs in the API process (one JSON line `sync.run.finished` when done) and is refused within 5 minutes of the last run or request (`429`, `Retry-After`).

## Changing the logo
The logo (issue #52) is one file, `apps/web/src/assets/logo.png`. It's the icon in the browser tab, bookmarks and an iPhone's "Add to Home Screen" (`apps/web/index.html`), the small picture before the site name in the header, and the larger one on the sign-in page (`src/components/logo.tsx`).
- **To replace it**: overwrite that file with a square PNG; 256×256 is plenty, keeping it near 100 kB. Bold, simple shapes read best at the tab's 16 px. To convert another format or shrink it on a Mac: `sips -s format png -z 256 256 <in> --out apps/web/src/assets/logo.png`. That forces 256×256, so a picture that isn't square comes out stretched: crop it to a square first (`sips -c <n> <n> <in> --out /tmp/square.png`, `<n>` its shorter side, keeps the centre), then shrink that. To keep a part that isn't in the centre, add `--cropOffset <top> <left>` (pixels from the top-left corner), e.g. `sips -c 710 710 --cropOffset 0 0 <in> --out /tmp/square.png` keeps the top-left 710×710. Check the result at tab size before committing: `sips -z 32 32` a copy and open it.
- **A different file name or format** (e.g. `logo.svg`): change the two `<link>` lines in `index.html` (and `type`), the import in `logo.tsx` and the expected path in `logo.test.tsx`; `pnpm test` fails if `index.html` names a file that doesn't exist.
- The build names it `assets/logo-<hash>.png`, so a new picture gets a new address and browsers fetch it instead of a cached copy. Chrome can still keep an old tab icon for a while: reload the page, or reopen the bookmark. On AWS it appears after a release (DEPLOY "Releasing").

## Running against the real sheet (after cut-over)
**Retired at the AWS cut-over (Stage 9a, 2026-12-02).** The real sheet and inbox are now handled by AWS only; the file was renamed `.env.prod-local.retired`, so any `--env .env.prod-local` stops with "No env file" (its values stay on disk, and `pnpm secrets:gitleaks` still reads it). Don't restore it while AWS runs: two setups would sync and publish from the same inbox. For the real data from the laptop, use `--env .env.aws` ([DEPLOY](DEPLOY.md)). The rest of this section is kept as the record of Stage 8.

From the Stage 8 cut-over ([ADR-0028](adr/0028-keep-label-trash-opt-in.md)): a separate `.env.prod-local` with `BUDGET_SPREADSHEET_ID` = the real ID, `GMAIL_RESOLVE_ACTION=label` (`trash` only if you choose to switch) and `TABLE_PREFIX=bh-local-prod-`, its own local tables, so nothing from dev testing reaches the real sheet. **Check the prefix**: a copy of `.env` keeps `TABLE_PREFIX=bh-dev-`, which would put the dev tables' pending suggestions next to the real sheet (approving one could duplicate a row typed by hand); every command that uses the tables prints `tables bh-local-prod-*`, and so does `dev:api` at start. Set them up once, each with `--env .env.prod-local`: `pnpm db:create-tables`, `pnpm migrate`, `pnpm users:add …`, `pnpm rules:set ./my-rules.md` (fresh tables have no rules), then `pnpm sync:init --from-now`, or `--since <date>` when the mail still in the mailbox is mail not yet entered (IMPLEMENTATION_PLAN Stage 8 step 3). Each set of tables counts its own daily AI limit, so run dev sync only when needed afterwards. Set the dev `.env` to `GMAIL_RESOLVE_ACTION=none` at the same time: it reads the same real inbox. Run the two halves in two terminals and sync with **Sync now** in the web app when you want (at most once every 5 minutes; a long gap between syncs loses nothing, though a gap with over 500 new emails needs `pnpm sync --allow-flood --env .env.prod-local` once). `pnpm sync:watch --env .env.prod-local` syncs every 15 minutes instead, if you ever want it:

```
pnpm dev:api --env .env.prod-local   # the API, with the real sheet's config
pnpm dev:web                         # the web app (no config of its own; it forwards /api to :8787)
```

`pnpm dev --env .env.prod-local` doesn't work: `pnpm dev` passes the flag to both halves, and the web dev server (Vite) stops with "Unknown option `--env`". Don't make `.env.prod-local` your default `.env`. If you ever switch to `trash`, emails labeled before the switch stay labeled in the inbox; bulk-trash the `processed` label in Gmail if you want them gone (RUNBOOK).
