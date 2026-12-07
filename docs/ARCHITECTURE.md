# Budget Helper — Architecture

Companion to [DESIGN.md](DESIGN.md). This file describes *how* the system is built: components, repo layout, data model, API, and the main flows.

## 1. System overview

```mermaid
flowchart LR
  subgraph Google
    GM[Gmail: budget inbox]
    GS[Google Sheets: Budget]
    GO[Google OIDC]
  end
  subgraph AWS
    CF[CloudFront]
    S3W[S3: web assets]
    APIGW[API Gateway HTTP API]
    API[Lambda: api]
    SYNC[Lambda: sync worker]
    SCH[EventBridge Scheduler 15 min]
    DDB[(DynamoDB)]
    S3R[(S3: raw emails)]
    SSM[SSM Parameter Store]
  end
  subgraph Anthropic
    AI[Claude API, US-only]
  end
  User((User browser)) --> CF
  CF -->|/*| S3W
  CF -->|/api/*| APIGW --> API
  SCH --> SYNC
  API -->|Sync now: async invoke| SYNC
  API --> DDB & S3R & GS & GM
  SYNC --> GM & DDB & S3R & AI & GS
  API --> GO
  API & SYNC --> SSM
```

Locally, the same code runs as:
- `apps/api` as a Node HTTP server (`pnpm dev:api`, port 8787)
- `apps/web` on the Vite dev server (`pnpm dev:web`, port 5173, proxies `/api` → 8787)
- the sync worker as a CLI (`pnpm sync`), plus an optional interval runner (`pnpm sync:watch`)
- DynamoDB Local in Docker Compose
- a filesystem blob store (`.data/blobs/`)
- the real Gmail (`GMAIL_RESOLVE_ACTION` `none` or `label`, never `trash`), a **dev copy** of the spreadsheet, and the real Anthropic API (`SUGGESTER=anthropic`), or `SUGGESTER=fake` for offline work

## 2. Repository layout (pnpm workspace)

```
budget-helper/
├─ apps/
│  ├─ api/                 # Hono app, route definitions (zod-openapi), Lambda handlers
│  │  ├─ src/app.ts        # createApp(deps): builds the Hono app (no AWS specifics)
│  │  ├─ src/wiring.ts     # real deps from config (DynamoDB Users, Google sign-in, JSON logger)
│  │  ├─ src/server.ts     # local Node server entry (pnpm dev:api)
│  │  ├─ src/lambda/api.ts # API Gateway handler (thin wrapper)
│  │  ├─ src/lambda/sync.ts# sync worker handler (scheduler, or "Sync now" `{runId}`)
│  │  ├─ src/auth/         # Google sign-in client, session/state tokens, PKCE
│  │  ├─ src/routes/       # auth, system (health, me), review (suggestions, emails, sync, meta, rules)
│  │  ├─ src/middleware/   # request ID + access log, session/permissions, csrf, error mapping
│  │  ├─ src/openapi-files.ts # generates the api-client contract (pnpm gen:openapi)
│  │  └─ src/e2e/          # the e2e API: createApp over in-memory fakes + synthetic seed (ADR-0022; never in prod)
│  └─ web/                 # Vite + React + TS SPA (pnpm dev:web on 5173; build → dist/site)
│     ├─ src/api/          # openapi-fetch client (generated types), zod-checked responses, TanStack Query hooks
│     ├─ src/components/ui/# shadcn/ui components, copied in (ADR-0021)
│     ├─ src/features/     # auth, inbox, suggestion-editor, sync (7a); email-viewer, attention, history, rules (7b)
│     ├─ src/test/         # MSW fake API, synthetic factories, render helper
│     └─ e2e/              # Playwright specs (*.e2e.ts) + config (7b; pnpm e2e, ADR-0022)
├─ packages/
│  ├─ contracts/           # zod schemas shared by api, web, domain (DTOs, enums, Operation)
│  ├─ domain/              # PURE logic, no I/O: parsers/ (forward unwrap, registry, one file per parser),
│  │                       #   routing, dedupe, tab registry, suggestion builder, candidate ranking, money/date utils
│  │  └─ test/fixtures/    #   scrubbed email fixtures per parser (ADR-0014)
│  ├─ app-services/        # orchestration with ports: SyncService, PublishService, ReviewService
│  │                       #   (+ `testing`: in-memory fakes of every port, used by app-services and api tests)
│  ├─ adapters/            # implementations of ports: gmail, sheets, dynamo repos,
│  │                       #   blob (fs/s3), claude suggester, fake suggester, clock, config,
│  │                       #   wiring/ (SyncService from config, Sync-now triggers; shared by scripts and api)
│  └─ api-client/          # generated OpenAPI spec + types (src/generated/, committed; pnpm gen:openapi)
├─ infra/                  # AWS CDK (TypeScript): BudgetHelper-Data (tables, raw-email bucket),
│                          #   BudgetHelper-App (Worker, Api, Web, Ops), and from Stage 9b BudgetHelper-Cert
│                          #   (the domain's certificate) and BudgetHelper-Deploy (GitHub OIDC + deploy role,
│                          #   laptop only); Lambdas bundled with esbuild from apps/api/src/lambda/*.ts
│                          #   (pnpm cdk …; DEPLOY, ADR-0029, ADR-0030)
├─ scripts/                # gmail-authorize, users, create-local-tables, migrations,
│                          #   fixtures-capture, fixtures-scrub, gen-private-gitleaks, eval
│  ├─ lib/                 #   shared helpers: env file, Google OAuth + read-only Gmail (fetch), scrubber
│  └─ hooks/               #   gitleaks.sh (shared by the lefthook pre-commit and commit-msg hooks)
├─ docs/
├─ .github/workflows/      # ci.yml: typecheck, lint, test, build, gitleaks (default + private rules);
│                          #   deploy.yml: manual diff/deploy from main via GitHub OIDC (Stage 9b, ADR-0030)
├─ docker-compose.yml      # dynamodb-local (+ optional dynamodb-admin)
├─ eslint.config.js        # flat config; eslint.boundaries.js enforces the dependency rule
├─ lefthook.yml            # git hooks (pnpm hooks:install)
├─ tsconfig.base.json      # strict options shared by every package (project references)
├─ vitest.config.ts        # one Vitest project per package
├─ .env.example
└─ CLAUDE.md
```

**Dependency rule**: `domain` depends only on `contracts`. `app-services` depends on `domain` + port *interfaces*. `adapters` implement those ports. `apps/*` wire everything together. This is what makes the domain heavily unit-testable and lets e2e tests swap Google and the AI for fakes.

The rule is enforced by tooling ([ADR-0013](adr/0013-toolchain.md)): `eslint.boundaries.js` lists which workspace packages each package may import (`no-restricted-imports`), and bans Node built-ins, I/O clients, I/O globals (`fetch`, `process`, …) and dynamic `import()` in `contracts`, `domain` and `app-services` (which reaches the outside world only through ports). Each package's tsconfig has `rootDir: "src"`, so relative imports into another package fail to compile; packages import each other only through `@budget-helper/<name>`.

### Ports
```ts
interface MailPort      { currentHistoryId(): Promise<string>;
                          listNewMessageIds({historyId, fallbackSince}): Promise<{ids, nextHistoryId, usedFallback}>;
                          listMessageIdsSince(since): Promise<{ids, nextHistoryId}>;
                          getMessage(id): Promise<FetchedMessage | undefined>;
                          readonly resolveAction: 'none'|'label'|'trash';   // GMAIL_RESOLVE_ACTION, for copy only
                          resolve(id): Promise<{status:'resolved', action:'label'|'trash'} | {status:'disabled'} | {status:'not_found'}> }
interface SheetPort     { readonly mfaOwesHeaders: [string, string, string];  // MFA_MONEY_OWES_HEADERS, for the mfa_money header check
                          readHeader(tab): Promise<string[]>; readRows(tab, {fromRow, toRow}): Promise<{rowNumber, result}[]>;
                          findNextEmptyRow(tab): Promise<number>; writeRow(tab, rowNumber, row): Promise<void>;
                          writeCell(tab, rowNumber, column A–F, value): Promise<void>; readCategoryVocab(tab): Promise<string[]>;
                          readDropdownLists(tab): Promise<{category, method}> }  // each {ok, options} | {ok: false, reason}
interface SuggesterPort { modelId; enrichPurchase(input, context): Promise<PurchaseEnrichment>; extractCalcio(input, {rulesText?, venues}): Promise<CalcioExtraction>;
                          fallbackExtract(input, context): Promise<FallbackExtraction> }
interface Logger        { info(event, fields?); warn(event, fields?); error(event, fields?) }  // IDs, counts, codes only
interface BlobPort      { put(key, body: Uint8Array | string): Promise<void>; get(key): Promise<Uint8Array | undefined> }
interface LockPort      { acquire(name, ttlMs): Promise<Lease | undefined>; renew(lease, ttlMs): Promise<Lease | undefined>;
                          release(lease): Promise<boolean>; forceRelease(name): Promise<boolean> }
interface Clock         { now(): Date }
interface SyncTrigger   { start(runId): Promise<void> }   // "Sync now": hand a run off without waiting (Stage 6b)
// + repositories: UsersRepo, EmailsRepo, SuggestionsRepo, InteractionsRepo, MemoryRepo, RulesRepo, MetaRepo
```
`SyncTrigger` (`ports/sync-trigger.ts`) has two adapters (`packages/adapters/src/wiring/sync-trigger.ts`): `InProcessSyncTrigger` (local API: runs `SyncService.run()` in the background in the API process and logs its summary) and `LambdaSyncTrigger` (AWS, used when `SYNC_FUNCTION_NAME` is set, which the API Lambda requires: an `InvocationType: Event` invoke with `{ runId }`; the sync Lambda must have `MaximumRetryAttempts: 0`, Stage 9a). The SyncService wiring itself (`createSyncService`, `createSuggester`, `createSheetsFor`, `createBlobStoreFor`) lives in `packages/adapters/src/wiring/sync.ts`, shared by the CLIs (`scripts/lib/sync-wiring.ts` is a thin wrapper), the local API and `lambda/sync.ts`.
The suggester port (`ports/suggester.ts`) takes the requests built by the domain (`enrichmentRequest`: tab, amount, date, merchant text or Venmo note and counterparty *class*, never the counterparty's name; `fallbackRequest`: the redacted subject and text of an unparsed email, the sender as a class, the New York send date, and `mode: judgment_only` for a known sender; the calcio request: the redacted log, its send time and New York date) plus a `SuggestionContext` (or, for calcio, a `CalcioContext`: rules and the past year's venues) (rules text, per tab the Category and Method lists, recent rows, merchant memory; DESIGN §12), and returns the contracts' `PurchaseEnrichment` / `CalcioExtraction` / `FallbackExtraction` (zod-validated). A method that still fails after its retry throws, preferably a `SuggesterError {code, retryable}` (the port's value-free error, like `GoogleApiError`); `SyncService` then uses `placeholderEnrichment` + `needs_review`, or leaves an unparsed email without a suggestion, and records the code (`suggesterErrorCode`: anything else is `unexpected`) for AI health (§6.2).
- `FakeSuggester` (`packages/adapters/src/suggester/`, `SUGGESTER=off` for AI-off production, `SUGGESTER=fake` for dev/tests; it records `off` or `fake` as the suggestion's `modelId`) is deterministic and offline: the merchant text or Venmo note as the description, category `Uncategorized`, every fallback "not budget-related", and the calcio placeholders (`placeholderCalcio`: the send date, duration 0, no team, nothing to cut).
- `ClaudeSuggester` (`packages/adapters/src/claude/`, `SUGGESTER=anthropic`, [ADR-0027](adr/0027-anthropic-api-direct.md)) calls Claude through Anthropic's API with `ANTHROPIC_API_KEY`, passed explicitly to the SDK client (`createAnthropicClient`) so no other credential on the machine is ever used. The client also pins the API host and turns SDK logging and tracing off, so `ANTHROPIC_BASE_URL` can't redirect it and `ANTHROPIC_LOG=debug` can't print prompts, and it refuses to start while `ANTHROPIC_CUSTOM_HEADERS` is set (the SDK would let it replace the key). Every request sets `inference_geo: 'us'` (US-only processing). It uses structured outputs with JSON schemas from versioned prompt templates (`prompts/enrich-purchase.v1.ts`, `prompts/fallback-extract.v1.ts`, `prompts/calcio-extract.v1.ts`), effort `low`, a 30 s timeout, no SDK retries and one retry of its own for throttling, 5xx (including the API's 529 "overloaded"), timeouts or an invalid answer; then it throws a value-free `ClaudeSuggesterError` (a `SuggesterError`; `code` such as `http_429`, `http_401`, `invalid_output`, `refusal`), whose message `describeError` prints (`ClaudeSuggesterError: claude call failed: http_401`). It logs (`ai.call`, `ai.retry`, and `ai.failed` with the final code before it throws) token counts, stop reasons, where the request ran and codes only (`op` is `enrich`, `fallback` or `calcio`).

Persistence ports live in `packages/app-services/src/ports/persistence.ts`, with the shared `VersionConflictError` and `AlreadyExistsError`. `BlobPort` uses `Uint8Array`, not Node's `Buffer`, because app-services does no I/O. `get` returns `undefined` for a missing key.

Google ports live in `packages/app-services/src/ports/google.ts`, with `GoogleApiError` (`api`, `operation`, HTTP `status`, short `reason` code such as `PERMISSION_DENIED` or `invalid_grant`, plus for Sheets the `tabKey`, and Google's structured `detail` such as `RATE_LIMIT_EXCEEDED` when sent; e.g. `sheets readHeader(partner_spending) failed: HTTP 400 INVALID_ARGUMENT`), `SchemaMismatchError` and `RowNotEmptyError`. The adapters (`packages/adapters/src/google/`) use the official per-API clients, and every call goes through `callGoogle`, which drops Google's message and the request, so errors never carry a tab title or a row ([ADR-0016](adr/0016-google-clients-and-raw-mime.md)):
- **Gmail** (`GmailAdapter`, OAuth refresh token): before its first real request, each adapter checks the token's mailbox (`getProfile`) is `GMAIL_ACCOUNT`, or throws `WrongMailboxError` (`resolve` under `none` makes no request at all). `history.list` pages from the stored history ID (`messageAdded` only; messages labelled `DRAFT`, `SPAM` or `TRASH` are skipped, matching the fallback query). The new cursor is the **first** page's `historyId`, so mail that arrives while paging is picked up by the next run rather than skipped. On a 404 on the first page (history expired) it falls back to `listMessageIdsSince`: read the current history ID **first**, then list all mail, `-in:drafts -label:processed after:<epoch seconds>` (Spam and Trash excluded by `messages.list`; resolved mail labeled `processed` left out in every mode, owner decision D3), oldest first. A first run started with `sync:init --since` uses the same listing directly. `getMessage` fetches `format=raw` and decodes it with `postal-mime` exactly like `pnpm fixtures:scrub`, and returns `undefined` for a deleted message. `resolve` ([ADR-0023](adr/0023-resolve-action.md), DESIGN §11) acts on one message, never the thread: `none` makes no request; `trash` is `messages.trash`; `label` is one `messages.modify` adding the `processed` label and removing `UNREAD`. The label's ID comes from `labels.list` (names compared case-insensitively) or `labels.create` when missing (a 409 from a racing create lists again), cached per adapter; a 400 or 404 with a cached ID looks the label up again and retries once (the label may have been deleted or recreated). A 404 for the message is `not_found`.
- **Sheets** (`SheetsAdapter`, service account): tab titles from config, always quoted in A1 notation. `writeRow` and `writeCell` check the header first (cached per adapter instance once it matched) and only accept rows ≥ 2. Every range comes from the tab's registered columns (A–F, or A–H for `mfa_money`, ADR-0032): the header read, row reads, the empty-row check and `writeRow`, which also refuses values of another width. `writeCell` accepts only columns A–F (adjusts, spending tabs only). `writeRow` also refuses a row that already has content in the tab's columns (`RowNotEmptyError`) and checks that Sheets reports one updated row. If the row is past the end of a full tab (Sheets answers 400 and the grid is shorter), it first inserts the missing blank rows at the bottom, copying the last row's formatting, at most 10 ([ADR-0017](adr/0017-grow-full-tabs.md)). `findNextEmptyRow` uses the last non-empty cell of column A. `readCategoryVocab` returns the distinct Category values of the last 500 rows, most used first. `readDropdownLists` makes one `spreadsheets.get` limited to the tab (fields: the Tables' `range` and `columnProperties`) and returns the options of columns C and D in the sheet's order, blanks and repeats dropped (`dropdownListOf`). A column counts only if exactly one Table starts at row 1 and covers it (by sheet position: the range's `startColumnIndex` plus the column's `columnIndex`; the API omits zeros), with `columnType: DROPDOWN` and a `ONE_OF_LIST` rule. Otherwise it gives a value-free reason (`no_table`, `several_tables`, `not_dropdown`, `rule_type`, `empty_list`); only a failed request throws.
- **Category and Method lists** (`packages/app-services/src/tab-lists.ts`, DESIGN §12): `readTabLists` reads both lists now (the dropdowns, then the last 500 rows only if Category has none; Method falls back to `routeMethods`: `CARD_ROUTES` for the tab + `Venmo`). `loadTabLists` adds the 6 h Meta cache (`VOCAB_TTL_MS`): a fresh `vocab#<tab>` is used as is; otherwise the sheet is read and the cache rewritten; if the read fails, the stale cache is used (or, with no cache, the recent rows' categories if they can be read, and the route methods) and nothing is written, so the next call tries the dropdowns again. Never throws, except sync's run-stopping errors. Each fallback is logged as `<sync|meta>.tab_lists.fallback {tabKey, column, reason}`, a failed read as `.tab_lists.unavailable`, and a fresh Method dropdown that lacks a routed method (exact spelling) as `.tab_lists.routes_missing {tabKey, missing, of}` (RUNBOOK). Used by sync (the AI context and `new_category`), `GET /meta/tabs` and `pnpm eval` (`readTabLists`, no cache); `pnpm sheets:lists` prints sources and counts only.
- **Calcio Location list** (`packages/app-services/src/calcio-locations.ts`, Stage 5c, DESIGN §9): `loadCalcioLocations` reads the calcio tab's last 200 rows and returns `recentLocations` (domain: distinct Locations of rows dated in the past 365 days, most recently used first, case-insensitive, blank and `unknown` left out). Cached in the same Meta item `vocab#calcio` (its `locations`; `categories` empty) for 6 h; a failed read uses the stale cache or an empty list (`meta.calcio_locations.unavailable`). Used by `GET /meta/tabs`. Sync computes the same list from the rows it reads anyway, for the AI's venues.

## 3. Tab registry (code)

`packages/domain/src/tabs.ts`, one entry per tab key:

```ts
export const TABS = {
  spending: {
    titleEnv: 'TAB_SPENDING_TITLE',
    headers: ['Date', 'Description', 'Category', 'Method', 'Price', 'Period'],
    columns: 'A:F',
    dateFormat: 'M/D/YYYY',
    rowSchema: SpendingRow,          // strict (writes): date, description, category, method, priceCents, period?
    sheetRowSchema: SheetSpendingRow, // lenient (reads): category and method may be blank
  },
  partner_spending: { titleEnv: 'TAB_PARTNER_SPENDING_TITLE', /* same shape as spending */ },
  calcio: {
    titleEnv: 'TAB_CALCIO_TITLE',
    headers: ['Date', 'Duration (minutes)', 'Location', 'Price', 'Notes', 'period'],
    columns: 'A:F',
    dateFormat: 'M/D/YY',
    rowSchema: CalcioRow,            // strict: date, durationMinutes, location, priceCents, notes (may be ''), period?
    sheetRowSchema: SheetCalcioRow,  // lenient: location may be blank
  },
  mfa_money: {                       // issue #40, ADR-0032
    titleEnv: 'TAB_MFA_MONEY_TITLE',
    headers: undefined,              // Item, Date, Price, Who Paid, <MFA_MONEY_OWES_HEADERS>, notes: tabHeaders(tab, owes)
    columns: 'A:H', lastColumn: 'H', width: 8,
    dateFormat: 'M/D/YYYY',
    rowSchema: MfaMoneyRow,          // strict: item, date, priceCents, whoPaid, owesCents [3 × cents | null], notes?
    sheetRowSchema: SheetMfaMoneyRow, // lenient: whoPaid may be blank
  },
} as const;
```

Every entry also has `lastColumn` and `width` (`'F'`, 6 for the A–F tabs). Spending-only logic (merchant memory, duplicate and reimbursed-row warnings, categories) checks `isSpendingAppend(op)` (contracts), so it never runs on calcio or MFA rows. `parseMfaOwesHeaders` (`packages/contracts/src/mfa.ts`) turns the three owes headers into the people, each column's debtor and creditor, and the default payer (the person owed in two columns); `mfaSplit` (`packages/domain/src/mfa.ts`) computes "Split price" (DESIGN §4.1).

**Two row schemas per tab.** Rows the app writes use the strict schema (an approval needs every field the app fills). Rows read back from the sheet may have been typed by hand with blank cells, so reads use the lenient schema: a dinner row with no Category must still show up as a reimbursement candidate. Date, Description (spending), Duration (calcio) and Price are required in both. Text written by the app is capped at 500 characters per cell; text read from the sheet has no cap, so a long hand-typed description isn't silently dropped from the candidates. Schemas live in `packages/contracts/src/rows.ts`.

**Conversions** (`packages/domain/src/tabs.ts`, pure; the Sheets adapter is the only caller):
- `rowToSheetValues(tabKey, row)` → exactly the tab's `width` values (six for A–F, eight for the MFA tab: item, date, price, who paid, the three owes amounts with blank for none, notes). The date is tab-formatted text (Sheets parses it as a real date; this relies on the spreadsheet's locale being US). Price and duration are real numbers (`centsToSheetNumber`), so `SUM` totals include them. Text cells go through `textCell`, which adds a leading apostrophe only to text that `USER_ENTERED` would change (DESIGN §10 lists the triggers: a start of `= + - @ ' #`, any `\p{N}` number character, `TRUE`/`FALSE`). Sheets stores that apostrophe as a "forced text" marker rather than as part of the value, so a description never becomes a formula (`=…` from an email) and `3/4`, `Mar 5` or `1-1` aren't reinterpreted. Other text is sent as is, because the marker stops a Table dropdown column (Category, Method) from taking the value as a choice. The API never returns the marker (`userEnteredValue`, `effectiveValue` and `formattedValue` are all plain), so it is checked on the dev sheet by eye (LOCAL_DEV "Live Google tests"). A blank period is an empty cell.
- `sheetValuesToRow(tabKey, values, formatted)` → `{ ok: true, row } | { ok: false, reason }`; never throws, and `reason` never contains cell contents. It needs two renders of each row, because neither works for every column. The adapter gets both from **one** `spreadsheets.get` with grid data (`effectiveValue` and `formattedValue` per cell), so they come from the same snapshot:
  - `values` (the unformatted value) supplies date, price and duration, so a price format that hides cents can't lose them. Dates come back as serials. Formatted strings (`$12.34`, `11/20/2026`, `11/20/26`) are accepted too.
  - `formatted` (the displayed text) supplies the text columns, because Sheets turns hand-typed text such as a weekly period `11/17` into a date whose unformatted value is a serial number.
  - Short rows are padded (the API omits trailing empty cells).
- `headersMatch(tabKey, row1, mfaOwesHeaders)`: exact comparison of the tab's registered columns (`tabHeaders`); columns after them are ignored. For `mfa_money` without the owes headers it is false.

Money is **integer cents** everywhere internally (`packages/domain/src/money.ts`); text amounts are parsed by `parseMoneyToCents` without floating-point multiplication and anything ambiguous (3+ decimals, bad comma grouping) is rejected, and cents become a two-decimal number only in `rowToSheetValues`. Dates are local calendar dates (`YYYY-MM-DD`) in `America/New_York` (`packages/domain/src/dates.ts`): `localDateOf(instant)` is the only place an instant becomes a date (an email sent at 22:30 New York time is already the next day in UTC), and all other date math is calendar arithmetic on `YYYY-MM-DD` strings, independent of the host time zone. Dates are formatted per tab at write time; two-digit years (`M/D/YY`) always mean 20YY.

`normalizeMerchant()` (`packages/domain/src/merchant.ts`) builds the merchant-memory key: lowercase, accents removed, processor prefixes before `*` (`SQ *`, `TST*`, `PAYPAL *`, …), store numbers, reference suffixes, `.com` and punctuation stripped.

## 4. Data model (DynamoDB, on-demand)

Every item has `schemaVersion` (number). Items are validated with zod on read and write ([ADR-0003](adr/0003-dynamodb.md)). Record schemas are in `packages/contracts/src/entities.ts` (and `suggestion.ts`). Repositories (`packages/adapters/src/dynamo/*-repo.ts`) add `schemaVersion` and key attributes on write, and strip them on read. A repository reads only its current `*_SCHEMA_VERSION`; any other version is refused with "run `pnpm migrate`" ([ADR-0015](adr/0015-schema-versions-and-migrations.md)). Validation errors name attribute paths and zod issue codes, never values.

Table names are `TABLE_PREFIX` + the name below (`bh-dev-Users` locally; prod gets its own prefix in Stage 9).

| Table | Keys | Main attributes | GSIs |
|---|---|---|---|
| `Users` | PK `email` (lowercased) | `permissions: ('read'\|'write'\|'admin')[]`, `createdAt`, `addedBy`, `lastLoginAt` | — |
| `SourceEmails` | PK `messageId` | `threadId`, `from`, `to`, `subject`, `internalDate`, `historyId`, `blobKeyHtml`, `blobKeyText`, `blobKeyHeaders`, `parserId`, `disposition` (`suggested`\|`ignored`\|`unparsed`\|`unreadable`: a placeholder for a message sync gave up on, §6.2), `suggestionIds[]`, `version`, `resolved?` (`{at, action: 'label'\|'trash'}`: done in Gmail, never acted on again; schema version 2, which replaced version 1's `trashedAt` through migration 0001), `dismissedAt?`, `dismissedBy?` (the audit record of a dismissal: such an email has no suggestion to hang an Interaction on), `gaveUp?` (`unreadable` only: `{at, firstFailedAt, runs, step: fetch\|process\|store, code}`), `noSuggestion?` (`unparsed` emails stored from item 7 before Stage 8 on: `{reason: not_budget\|ai_off\|account_security\|ai_limit\|ai_failed\|processing_error, aiCode?}`, why sync made no suggestion; kept after "Add to budget"; additive, no schema bump), `ingestedAt`; `threadId` is absent on a placeholder. Storage-only: `waiting` (below) | `byDisposition` (PK `disposition`, SK `internalDate`); `byWaiting` (PK `waiting`, SK `internalDate`, sparse: emails still waiting in Needs attention; ADR-0024) |
| `Suggestions` | PK `id` (ULID) | `kind` (`purchase`\|`venmo_payment`\|`reimbursement`\|`calcio`\|`fallback`\|`manual`: "Add to budget", §5), `status`, `version`, `sourceMessageIds[]`, `dedupeKey?`, `aiOperations`, `operations`, `draft?` (fallback and manual only: a partial row to complete by hand, with no operations), `opStatus[]`, `warnings[]`, `confidence`, `rulesVersion`, `modelId`, `parsedEvent`, `createdAt`, `updatedAt`, `publishedAt?`, `publishError?`, `askPartner?` (`{at, by, question?}`: flagged for the partner, set and cleared only on a pending suggestion; kept after approve/reject; additive, no schema bump, ADR-0026), `calcioTeam?` (`calcio` only: the normalized team the AI read, remembered with the approved row under `calcio-team#<team>`; additive, no schema bump, Stage 5c) | `byStatus` (PK `status`, SK `createdAt`), `byDedupeKey` (PK `dedupeKey`, sparse) |
| `Interactions` | PK `suggestionId`, SK `sk` = `<at>#<id>` | `id` (ULID), `at`, `action` (`create`\|`edit`\|`approve`\|`reject`\|`retry`\|`dismiss`\|`ask_partner`\|`answer_partner`), `userEmail`, `before`, `after`, `note?` | — |
| `Memory` | PK `key` (`merchant#<normalized>` or `calcio-team#<team>`), SK `sk` = `<at>#<suggestionId>#<ulid>` (the ULID keeps a split suggestion's rows written in one millisecond apart, ADR-0031; older items lack it and sort the same) | `at`, `tabKey`, `row` (final approved values), `suggestionId` | — |
| `ParsingRules` | PK `ruleset` (`default`), SK `sk` = version zero-padded to 6 digits | `version`, `text`, `createdBy`, `createdAt`, `active` | — |
| `Meta` | PK `pk` | sync cursor (`pk=sync#gmail`: `historyId`, `startFrom` (set by `sync:init`), `lastRunAt`, `lastSuccessAt`, `lastError`, `failing`, `floodAllowed`, `lastAiIssue` (`{at, kind: failed\|limit, code?, failures, skipped, limit?}`, AI health, §6.2; additive, no schema bump, owner decision D2)), locks (`pk=lock#<name>`: `owner`, `expiresAt`), applied migrations (`pk=migration#<id>`: `appliedAt`), Category and Method lists cache (`pk=vocab#<tab>`: `categories`, `categorySource` `dropdown`\|`recent_rows`, `methods` only when they came from the dropdown, `locations` on `vocab#calcio` only (the editor's Location list, Stage 5c; additive), `fetchedAt`; schema version 2 with no migration: a version-1 item can't be read, which the cache treats as a miss and overwrites), daily AI usage (`pk=ai-usage#<YYYY-MM-DD>`: `date`, `calls`; incremented with one conditional update per AI call, so the daily limit holds across concurrent runs; one small item per day), last "Sync now" (`pk=sync-request`: `requestedAt`, `runId`; a conditional put that only succeeds outside the 5-minute cooldown) | — |

Repository behavior worth knowing:
- **Suggestions**: `create` fails if the id exists. `update(next, expectedVersion)` is a conditional put (`version = expectedVersion`). It stores `expectedVersion + 1`, and throws `VersionConflictError` if the item changed or `NotFoundError` if it was never stored, so of two concurrent edits only one wins. `listByStatus` and `SourceEmails.listByDisposition` page newest first with an opaque cursor.
- **The waiting list is exact** ([ADR-0024](adr/0024-waiting-index-and-unreadable-emails.md), item 3 before Stage 8). `DynamoEmailsRepo`'s `to()` derives a storage-only `waiting` attribute on every write: the disposition, for an `unparsed`, `ignored` or `unreadable` email without `dismissedAt`, and absent otherwise; `from()` strips it, so `SourceEmail` doesn't change and no caller sets it. `listByDisposition(d, page, {dismissed: false})` for those dispositions reads the sparse `byWaiting` index: one query per page, however many emails were dismissed. Resolving an email in Gmail keeps it there; only Dismiss takes it out. The index is eventually consistent, so a just-dismissed email may show for a moment. `dismissed: true` (History) and `suggested` still read `byDisposition` with a `dismissedAt` filter (applied after `Limit`), repeating the query up to 5 times to fill a page, so a History page may be short while `cursor` is set. A cursor from one index is refused by the other.
- **The "Ask partner" list** (`listByStatus(status, page, {askPartner: true})`, ADR-0026) filters the `byStatus` query with `attribute_exists(askPartner)`. Each query reads up to what's left of `ASK_PARTNER_SCAN_LIMIT` (1000) items and keeps the first `limit` matches; the cursor is the last kept item's index key, so nothing is skipped. Usually one query per page; past 1000 pending suggestions a page may be short while `cursor` is set.
- **Dedupe lookups read a GSI, which is eventually consistent**: a suggestion created a moment ago may not be found yet. Sync (Stage 5a) must also remember the dedupe keys it created in the current run.
- **SourceEmails**: `create` fails if the message is already stored (`AlreadyExistsError`), which keeps ingest idempotent. `update(next, expectedVersion)` works like Suggestions' update, because sync, dismiss and resolving can each update the same email.
- **ParsingRules**: `createVersion` writes version N+1 and turns the previous active version off in one transaction. A concurrent creator gets `VersionConflictError`, so exactly one version is active.
- **Leases** (`DynamoLeaseLock`, `lock#<name>`): `acquire` is a conditional put that succeeds only if the item is missing or `expiresAt <= now`. Every acquisition gets a fresh random owner id. `renew`/`release` act only while that owner still holds the lease, and `forceRelease` (`pnpm meta:unlock`) removes it unconditionally. Expiry compares the caller's clock with `expiresAt`, which assumes NTP-synced hosts. Long work should `renew` before expiry.
- **Migrations**: `pnpm migrate` runs `scripts/migrations/NNNN-*.ts` not yet recorded as `migration#<id>`, in order, under `lock#migrate` ([ADR-0015](adr/0015-schema-versions-and-migrations.md), `scripts/migrations/README.md`). `0002-email-waiting` backfills `waiting` on stored waiting emails through `repo.update` (no schema-version bump, ADR-0024).

**Operation shape** (`packages/contracts`):
```ts
type Operation =
  | { type: 'append'; tabKey: TabKey; row: SpendingRow | CalcioRow }
  | { type: 'adjust'; tabKey: 'spending' | 'partner_spending';
      rowRef?: { rowNumber: number; expected: { date: string; description: string; priceCents: number } };
      deltaCents: number };   // negative for reimbursements; rowRef absent until a row is picked (sync can't know it)
type OpStatus = { index: number; state: 'todo' | 'writing' | 'done' | 'failed'; rowNumber?: number; error?: string };
```

**Blob keys**: `emails/<messageId>/body.html`, `emails/<messageId>/body.txt`, `emails/<messageId>/headers.json` (`emailBlobKeys()` in app-services, which writes them during sync; `headers.json` holds the decoded From/To/Subject/Date, thread ID and labels). Keys are validated: `/`-separated segments of letters, digits, `.`, `_` and `-`, with no segment starting with `.`. So the filesystem store (`BLOB_STORE=fs`, `.data/blobs/`, written atomically, files mode 600) can't be steered outside its directory. The S3 store (`BLOB_STORE=s3`) uses the same keys in `BLOB_S3_BUCKET`.

**Table definitions** live in one module (`packages/adapters/src/dynamo/tables.ts`) imported by both CDK and `scripts/create-local-tables.ts`, so local and cloud tables never drift apart. All tables are on-demand, and every GSI projects all attributes. `pnpm db:create-tables` creates missing tables and adds any GSI an existing table lacks (`UpdateTable`, one per call, waiting until ACTIVE; existing indexes and data are left alone; DynamoDB fills a new GSI from the stored items), so local tables don't drift. It and `pnpm db:reset` refuse any endpoint that isn't localhost. AWS tables are CDK's.

## 5. API (OpenAPI 3.1, generated from zod)

Base path `/api`. Every endpoint except `auth/*` and `health` requires a session. "Perm" is the required permission.

| Method & path | Perm | Purpose |
|---|---|---|
| `GET /health` | — | liveness |
| `GET /auth/google/start` | — | redirect to Google (state + PKCE, stored in a short-lived signed cookie) |
| `GET /auth/google/callback` | — | exchange code, verify ID token, allowlist check, set session cookie |
| `POST /auth/logout` | — | clear cookie |
| `GET /me` | read | current user + permissions |
| `GET /suggestions?status=&askPartner=&cursor=&limit=` | read | list (default `pending`), newest `createdAt` first (`byStatus` index); `askPartner=true` only flagged ones (§4) |
| `GET /suggestions/{id}` | read | suggestion + source email summaries (no body) + `missingMessageIds` + interactions |
| `GET /suggestions/{id}/candidates` | read | per adjust: the top 5 reimbursement candidate rows (computed live, DESIGN §8) |
| `PATCH /suggestions/{id}` | write | edit `operations` of a pending suggestion (body includes `version`); an adjust keeps its picked row |
| `POST /suggestions/{id}/pick-row` | write | `{version, opIndex, rowNumber}`: the server reads that row and sets the adjust's snapshot (owner decision D2); pending, or `publish_failed` for an adjust not yet written |
| `POST /suggestions/{id}/approve` | write | optional edited `operations` + `version` → publish inside the request → the suggestion `published` or `publish_failed` (ADR-0020) |
| `POST /suggestions/{id}/reject` | write | optional `note`; pending or `publish_failed` |
| `POST /suggestions/{id}/ask-partner` | write | `{version, question?}`: flag a pending suggestion "Ask partner" (again: replaces the question); `ask_partner` Interaction (ADR-0026) |
| `POST /suggestions/{id}/answer-partner` | write | `{version, note?}`: clear the flag ("Done, submit review"); stays pending; `invalid_state` if not flagged or not pending |
| `POST /suggestions/{id}/retry` | write | retry `publish_failed`, or a `publishing` left by a crash once its lock expired |
| `GET /emails?disposition=&dismissed=&cursor=&limit=` | read | `disposition` `unparsed` (default), `ignored`, `unreadable` or `suggested`, newest first; `dismissed=false` only emails still waiting (Needs attention; exact, from `byWaiting`), `true` only dismissed ones (a page may be short while `cursor` is set) |
| `GET /emails/{messageId}` | read | metadata + linked suggestions |
| `GET /emails/{messageId}/raw?format=html\|text\|headers` | read | `{format, content}`: raw content as a JSON string (never `text/html`; the web app uses `srcdoc`) |
| `POST /emails/{messageId}/dismiss` | write | `{version}`: resolve an unparsed, ignored or unreadable email (labels or trashes it per `GMAIL_RESOLVE_ACTION`; sets `dismissedAt`, `dismissedBy`, and `resolved` unless `none`) |
| `POST /emails/{messageId}/suggestion` | write | `{version}`: "Add to budget" for an unparsed or ignored email not dismissed → a pending `manual` suggestion (no operations; `draft` = the email's New York date and its one money amount, if any) and the email `suggested`. Repeating it answers with the same suggestion; `invalid_state` if dismissed (also when a Dismiss won the race), unreadable or already suggested (ADR-0025) |
| `POST /sync` | write | start sync asynchronously → `202 {runId}`; `429 rate_limited` within 5 minutes of the last run or request |
| `GET /sync/status` | read | initialized, last run, last success, last error, `lastAiIssue` (the last AI problem not yet cleared; item 7 before Stage 8), last request, pending count (up to 1000), `resolveAction` (for the Dismiss/Reject copy), `gmailAccount` (the budget inbox address, for "Open in Gmail" links; owner decision Q3, item 3), `partnerReviewLabel` (`PARTNER_REVIEW_LABEL` or "Ask partner"; may hold the partner's name, never logged; item 4), `partnerTabLabel` (`PARTNER_TAB_LABEL` or "Partner spending": the partner tab's name in the app; same handling) |
| `GET /meta/tabs` | read | tab schemas + the Category and Method lists for form building (the sheet's dropdowns, or their fallbacks; DESIGN §12), and calcio's `locations` (the past year's venues, most recently used first; DESIGN §9) |
| `GET /rules` | read | active parsing rules |
| `GET /rules/versions` | read | every rules version, newest first, at most 50 (Stage 7b, owner decision D4: everyone sees them, only admins save) |
| `PUT /rules` | admin | new rules version |
| `GET /openapi.json` | read | the spec (Swagger UI at `/api/docs` in dev only) |
| `POST /auth/test-login` | — | **test mode only** (`NODE_ENV=test`): `{email}` of an allowlisted user → the real session cookie, for e2e tests. Not in the spec; the Lambda refuses to start with any `NODE_ENV` but `production` |

Built in Stage 6a: `health`, `auth/*`, `me`, `openapi.json`, `docs`; the rest in 6b (`apps/api/src/routes/review.ts`, over `PublishService` and `ReviewService`, built per request by `deps.services()` so each request gets a fresh Sheets adapter and header check).

Errors use one shape: `{ error: { code, message, details? } }`, with codes like `version_conflict`, `invalid_state`, `sheet_busy`, `rate_limited`, `forbidden`, `validation_failed`. Messages are fixed text, never input; `validation_failed` details list the failing paths and zod issue codes (or the service's problem codes, e.g. `adjust_without_row`), not values. The services' refusals (`ServiceError`) map to `not_found` 404, `version_conflict` / `invalid_state` / `sheet_busy` 409, `validation_failed` 400, `rate_limited` 429 with `Retry-After` and `details.retryAfterSeconds`. A publish that fails is not an HTTP error: approve and retry answer 200 with the suggestion `publish_failed` and its `publishError` code (`schema_mismatch`, `row_moved`, `row_not_empty`, `row_out_of_range`, `sheets_error`, `lease_lost`, `internal`). No session (missing, invalid, expired, or the user was removed) → 401 `unauthorized`, and the cookie is cleared; a missing permission or CSRF header → 403 `forbidden`; an unknown route → 404 `not_found`; anything unexpected → 500 `internal` (only the error's class name is logged). The sign-in callback is a browser navigation, so its failures are small HTML pages (strict CSP, no scripts) instead of JSON.

**Request handling** (`apps/api/src/app.ts`, in order): request ID (`X-Request-Id`, on every log line) and one `api.request` log line (method, path without the query string, status, ms); `Cache-Control: no-store` and Hono's secure headers on every response; CSRF on `/api/*` (every method except GET/HEAD/OPTIONS needs `X-Requested-With: budget-helper`); then per route `requirePerm(perm)`, which verifies the session cookie, re-reads the user (consistent read) and checks the permission. Permissions don't imply each other. Routes without a permission (health, auth) never touch the session or the database. The local server binds to 127.0.0.1.

**Config**: the API validates `API_CONFIG_KEYS` (`loadApiConfig`: everything sync needs, because it resolves mail, writes the sheet and runs "Sync now" in-process locally, plus `NODE_ENV`, `APP_BASE_URL`, `API_PORT`, the login keys and the optional `SYNC_FUNCTION_NAME`). The API Lambda refuses to start without `SYNC_FUNCTION_NAME` (it would otherwise run a whole sync inside itself). Relative paths in config resolve against the env file's directory locally and the working directory in Lambda. `APP_BASE_URL` is the origin the browser uses (no path); it must be https in production.

**Sync now** (`ReviewService.requestSync`): refused with `invalid_state` before `pnpm sync:init`, and with `rate_limited` if the last finished run started (`SyncCursor.lastRunAt`) or the last request was made less than 5 minutes ago (owner decision, Stage 5b: protects Gmail/Sheets quotas; AI is capped per day anyway). The request is recorded with a conditional put (Meta `sync-request`), so two clicks can't both pass, then handed to the `SyncTrigger`. A run already in progress isn't visible to the cooldown (`lastRunAt` is written when a run ends): the triggered run finds `lock#sync` held and returns `locked`, so nothing stacks.

**Contract pipeline**: routes are defined with `@hono/zod-openapi` (component names via zod's `.meta({ id })`, since contracts' schemas predate the OpenAPI extension) → `pnpm gen:openapi` writes `packages/api-client/src/generated/openapi.json` → `openapi-typescript` generates `schema.ts` next to it (both committed) → the web app uses `openapi-fetch` with `paths` from `@budget-helper/api-client`. Stale files fail `pnpm test` (`openapi-files.test.ts`) and a CI step that regenerates and diffs them.

## 6. Key flows

### 6.1 Sign-in
```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant G as Google
  B->>A: GET /api/auth/google/start
  A-->>B: 302 to Google (state, nonce, PKCE S256 challenge) + __Host-oauth cookie (10 min)
  B->>G: consent (openid email profile, account chooser)
  G-->>B: 302 /api/auth/google/callback?code&state
  B->>A: callback (+ __Host-oauth, cleared now)
  A->>A: verify the state cookie; state from the URL must match
  A->>G: exchange code (+ verifier, same redirect URI)
  A->>A: verify id_token (RS256 with Google's keys, iss, aud, exp, nonce); email_verified or 403 page
  A->>A: Users.get(email) → 403 page if absent; Users.recordLogin (conditional: never re-creates a removed user)
  A-->>B: Set-Cookie __Host-session=JWT(12h); 302 /
```
- **Tokens** (`apps/api/src/auth/tokens.ts`): both cookies hold HS256 JWTs signed with `SESSION_JWT_SECRET`, each with its own audience so one can't stand in for the other. The session holds only the email (`sub`); permissions come from Users on every request. The sign-in state holds `state`, the PKCE verifier and the nonce. The session is stateless: signing out clears the cookie, and removing the user cuts off a copied token at once.
- **Redirect URI**: `${APP_BASE_URL}/api/auth/google/callback`; it must be listed on the web OAuth client (SETUP §2.6). Locally `APP_BASE_URL` is the web app's dev server (`http://localhost:5173`), which passes `/api` to the API, so the callback, the session cookie and the app share one origin; the callback's `302 /` lands on the web app. (Until Stage 7a it pointed at the API itself, which showed a placeholder page at `/`.)
- **Google** (`apps/api/src/auth/google-login.ts`): the only code calling Google's login endpoints (10 s timeout). Its `LoginError` carries a code (`exchange_failed`, `exchange_timeout`, `id_token_invalid`) and an HTTP status, never Google's message, the code or a token.
- `__Host-` cookies must be Secure; browsers accept Secure cookies on `http://localhost`, so the same attributes work locally.

### 6.2 Sync
```mermaid
sequenceDiagram
  participant S as SyncService
  participant M as Meta
  participant G as Gmail
  participant D as Dynamo/Blob
  participant P as Domain (parse/route)
  participant AI as Claude API
  S->>M: acquire lock#sync (lease 5 min, renewed when half is left)
  S->>M: read cursor (none → "run pnpm sync:init")
  S->>G: history.list(historyId) [404 → messages.list(all mail, after: last success − 1 day)] or, with only startFrom, messages.list(all mail, after: startFrom)
  loop each new messageId
    S->>D: exists? → skip
    S->>G: messages.get(format=raw) → skip Draft/Spam/Trash
    S->>P: unwrap forward, parse → events (no parser → unparsed; every email is stored, ADR-0018)
    S->>D: Venmo self↔partner: find the other copy (byDedupeKey, date ±1, + this run's) → link instead of a new suggestion
    S->>AI: enrich / calcio extract (redacted log), or for unparsed mail (not account-security) the fallback on redacted text (validated with zod)
    S->>D: calcio: the team's venue (memory calcio-team# + the calcio tab's rows)
    S->>P: build draft; case-only category fix (snapToOptions); possible_duplicate vs pending appends + the tab's last 200 sheet rows (+ reimbursed rows for card appends)
    S->>D: put blobs, Suggestion(pending) / link, then SourceEmail (last)
    S->>G: resolve a copy linked only to resolved suggestions (never ignored/unparsed mail); none → log "would resolve"
  end
  S->>M: save new historyId, lastSuccessAt (only if every message was stored); release lock
```
Code: `SyncService` (`packages/app-services/src/sync-service.ts`) over the domain's `parseView`, `planVenmo`/`enrichmentRequest`/`buildDraft` (`suggestion-builder.ts`), for calcio `calcioNotes`/`checkCalcioDate`/`durationInText`/`calcioVenue`/`recentLocations` (`calcio.ts`), `duplicateWarnings`, `reimbursedDuplicateWarnings`/`appReimbursements`/`sheetReimbursements` (`reimbursed.ts`), `snapToOptions` and `newCategoryWarnings` (`categories.ts`), `venmoDedupeLookupKeys`/`venmoLinkDecision` (`dedupe.ts`), and for unparsed mail `isAccountSecurityMail`, `fallbackRequest`/`fallbackDraft` (`fallback.ts`) and `redactForAi` (`redact.ts`). CLI: `pnpm sync` (`scripts/sync.ts`); wiring in `scripts/lib/sync-wiring.ts`.

**Failure policy.** Each message is processed independently.
- A message that can't be **fetched, looked up against storage** (dedupe, pending suggestions, rules version) **or stored** (Gmail, DynamoDB or blob error) isn't recorded at all; the cursor is **not** advanced while any message of the run failed that way, so the next run retries it (stored messages are skipped). `lastError` says how many, and the cursor's `failing` list records how many runs each one has failed and since when. Once a message has failed 3 runs **and** its first failure is at least 24 h old, sync **gives up** on it (logs `sync.message.gave_up` once, names it in `lastError`): one poison message can't freeze the cursor, while an outage (Gmail 5xx, storage down) only delays mail instead of skipping it (RUNBOOK). Giving up first stores an **`unreadable` placeholder** (`recordGaveUp`): the message ID and `gaveUp {at, firstFailedAt, runs, step, code}` (the step and value-free error code of its last failure), no content and no address, `internalDate` = the first failure. It is listed under Needs attention → "Couldn't be read" until dismissed (owner rule: every email is seen; [ADR-0024](adr/0024-waiting-index-and-unreadable-emails.md)). It is written once; an existing record counts as recorded and is never overwritten. If the write fails, the message isn't given up on in that run: it keeps holding the cursor (`sync.message.gave_up_not_recorded`) and the next run tries again (owner decision Q2). A placeholder makes the message "stored", so later listings skip it: sync never retries it.
- A failure **after the fetch** (parser, builder, validation) stores the email as `unparsed` with no suggestion, so one bad message can't block the inbox. The suggester is the exception, so an AI outage never costs a known-sender email: a failed enrichment or calcio extraction gives a suggestion with placeholders and `needs_review`, and a failed fallback leaves the email `unparsed` (both counted as `aiFailures` in the summary, with the most serious code as `aiFailureCode`). **AI health** (item 7 before Stage 8): `nextAiIssue` turns the run's AI counts into the cursor's `lastAiIssue`: `failed` with that code when a call failed, else `limit` when a limit stopped calls, else cleared if the run made AI calls, else unchanged (owner decision D1); it is written with the cursor in both outcomes (advanced or held) and with a run-stopping error's `lastError`. The failure's cause is named in the suggestion's warning (`aiUnavailableWarningMessage`), and an unparsed email stores `noSuggestion`. The wording for every case is in `packages/contracts/src/ai-health.ts`, shared with the web app. A run stops calling the suggester after `MAX_AI_CALLS_PER_RUN` (100) calls, or once the New York day has used `MAX_AI_CALLS_PER_DAY` (100), with the same two outcomes (`aiCallsSkipped`, `aiLimit`, logged once as `sync.ai.limit_reached`). The daily counter is written before each call; if that write fails, the message is retried next run, so no AI call is ever made uncounted. With the AI off (`SUGGESTER=off`/`fake`, `usesAi: false`) nothing is counted or limited. An email can be paid for twice only when its AI call succeeded but something after it failed in a retryable way (storing it, or a later storage read for another event of the same message): it is re-processed next run, at most until sync gives up on it (above). Every repeat is counted again, so the limits still hold.
- A wrong mailbox (`WrongMailboxError`), a revoked token (`invalid_grant`) or a lost lock stops the run, records `lastError` and leaves the cursor where it was. So does the **flood breaker** (`SyncFloodError`): a listing with more than `MAX_NEW_MESSAGES_PER_RUN` (500) messages not yet stored is not processed at all, before any fetch, write or AI call (only a listing over 500 is checked against storage, at most 501 reads), unless the run has `allowFlood` (`pnpm sync --allow-flood`, refused with `--watch`). A plain per-run message limit isn't used, because the history cursor can't stop partway (DESIGN §12). An allowed run whose listing was over the limit but that can't advance the cursor marks it `floodAllowed`: later runs skip the breaker until the cursor advances, which drops the flag (a run-stopping error keeps whatever flag was there). The lease is renewed when less than half is left, checked again before each message's writes (a slow fetch or AI call may have eaten it) and renewed before the cursor write; after losing it, the run writes nothing more, not even `lastError`, since another run now owns the cursor. Google requests time out after 20 s (`GOOGLE_REQUEST_TIMEOUT_MS`).
- The email is written **last**: its existence marks the message as done. A crash between creating a suggestion and creating its email reprocesses the message next run. Suggestion IDs are derived from the message and event (`suggestionIdFor`, `packages/app-services/src/suggestion-id.ts`: a ULID whose time part is the message's receive time and whose other 80 bits hash `messageId#eventIndex`), so the re-run finds the stored suggestion and reuses it: no second suggestion (an adjust-only reimbursement would otherwise reduce the row twice) and no second AI call.

**Linking Venmo copies.** A copy is linked to an existing suggestion only if that suggestion has exactly one source email and it came from the *other* person's account (owner derived from the stored event's envelope). A second copy from the same account, or a third copy, is a separate transfer of the same amount: it gets its own suggestion with `possible_duplicate`. Linking happens before the suggester is called, so a linked copy costs no AI call. The GSI is eventually consistent, so the run also remembers the suggestions it created.

**Duplicate check.** Appends are compared (tab, date, amount) with pending suggestions (listed once per run, plus this run's) and with the last 200 rows of each tab the run appends to (read once per tab per run). If a tab can't be read, the check uses only the pending suggestions for it and the summary says so; the sync itself carries on. A card purchase's appends also get the **reimbursed-row** check (DESIGN §6, Stage 5c): the tab's rows, the other spending tab's rows (its `Venmo` rows are evidence, so a failed read of that tab is listed in `duplicateCheckSkipped` too), and the reimbursements the app published (`listByStatus('published')`, newest first, stopping at 60 days or 1,000 suggestions, once per run; a failed listing logs `sync.duplicate_check.reimbursements_unavailable` and leaves them out). A warning already given by the exact check for the same operation isn't repeated.

**Calcio.** A calcio log is counted against the AI limits like any suggester call. The calcio tab's rows are read before the AI call (shared with the duplicate check; their past-year venues go into the prompt). After it, the team's newest `calcio-team#<team>` memory entry is read (best-effort) and `calcioVenue` picks the venue (DESIGN §9). A failed call (`sync.ai.calcio_failed`, counted in `aiFailures`) or a limit gives placeholders with the cause in the warning, never an `unparsed` email.

**What is stored.** Every message except Spam, Trash, drafts and mail the inbox itself sent (`SENT` without `INBOX`) is stored ([ADR-0018](adr/0018-store-every-inbox-email.md)); there is no sender filter. One no parser handles gets the AI fallback (DESIGN §12). If the fallback proposes something, the email is `suggested` with a `fallback` suggestion; otherwise it stays `unparsed` and shows under "Needs attention". Account-security mail is never sent to the AI.

**AI context.** Per run, the rules are read once; per tab, the Category and Method lists (`loadTabLists`, §2: the sheet's dropdowns or their fallbacks, Meta `vocab#<tab>` cache re-read when older than 6 h; on a read failure a stale cache is used, or, with no cache, the recent rows' categories if readable, else none, which skips `new_category`) and the last 200 rows (shared with the duplicate check; the AI gets the last 50). Memory (`merchant#<normalized>`) is read per card purchase. All of it except the rules is best-effort: a failed read leaves it out of the prompt.

On the 404 fallback, `messages.list` excludes Trash and the search excludes `label:processed`: resolved mail is in Trash or labeled, and mail trashed by hand before the app existed must not come back as suggestions. `fallbackSince` = last success (or `startFrom`) minus a day; messages already stored are skipped.

**Starting point.** Without a cursor, sync does nothing and says to run `pnpm sync:init`: `--from-now` stores the current history ID and the time as `startFrom` (existing mail is never suggested; if history expires before the first success, the fallback lists from a day before `sync:init`); `--since YYYY-MM-DD` stores only `startFrom` (midnight in New York), so the first run lists mail received since then, Trash excluded, and stores a history cursor afterwards.

### 6.3 Approve / publish
`PublishService` (`packages/app-services/src/publish-service.ts`), inside the approve/retry request ([ADR-0020](adr/0020-publish-in-request-resume-by-retry.md)):
1. Check: the suggestion's `version` matches (else `version_conflict`), it is `pending` (approve) or `publish_failed` / `publishing` (retry), and its operations can be published (`publishProblems`: not empty, every adjust has a `rowRef`, no adjust below zero; else `validation_failed`). Edited operations are validated against the strict tab schemas, and each adjust keeps its stored `rowRef` (only pick-row sets one).
2. Acquire `lock#publish:<id>` and `lock#sheet:<tab>` for each tab touched, in tab order (2-minute leases, renewed before each operation). One held → `409 sheet_busy`, nothing changed. For `publishing`, getting the lock is what proves the earlier publish is no longer running.
3. Under the locks: refuse (`invalid_state`) if another suggestion's adjust of the same row (row number or snapshot) stopped in `writing`.
4. Versioned update → `status=publishing` (approve: the edited operations, every op `todo`; retry: `failed` ops back to `todo`, `writing` kept). Write an `approve` / `retry` Interaction with before/after.
5. Header check per tab (row 1 across the tab's columns vs `tabHeaders`), then each op whose state isn't `done`, in order:
   - `append`: if `writing` and its intended row holds exactly its content → `done`. Otherwise persist `writing` with the next empty row (column A), write the tab's columns (A:F, or A:H for `mfa_money`), persist `done`. A matching row anywhere else is never taken as its own.
   - `adjust`: read the row (`writing` → the row it was writing to) and compare with `expected`: as snapshotted → persist `writing`, write the new price to column E, persist `done`; already the adjusted price and the op was `writing` → `done`; otherwise scan the tab for exactly one row matching the snapshot (after a `writing` attempt, an adjusted match counts) or fail `row_moved`.
   - Every state change is a versioned update. A concurrent change that doesn't touch the publish (sync linking a Venmo copy) is re-applied after renewing the leases; anything else is `lease_lost` and nothing more is written.
6. All done → `published` + `publishedAt`. Any failure → `publish_failed` with a value-free `publishError`; the failing op keeps `writing` if it had reached it, else `failed`.
7. Card purchases: memory `merchant#<normalized>` → final row (spending rows only, never MFA rows); calcio suggestions with a `calcioTeam`: `calcio-team#<team>` → final row, so the venue the user approved is the team's next venue (best effort; Stage 5c).
8. For each source message (`resolveSourceEmails`, `email-resolve.ts`, also after reject): if it is a stored `suggested` email without `resolved` and every linked suggestion is published or rejected → `MailPort.resolve` (label or trash; under `none` log `email.would_resolve`), then set `resolved: {at, action}` from what ran. A missing email or suggestion is skipped (`email.resolve_skipped`); a failure is logged (`email.resolve_failed`) and doesn't fail the publish. Sync's linked-copy rule and Dismiss use the same `resolved` check and the same port call, so the three never differ by mode (ADR-0023).

`ReviewService` (`review-service.ts`) does the rest: edit, "Ask partner" (`askPartner` / `answerPartner`: versioned, pending only, with an Interaction; ADR-0026), pick-row (reads the row; for a self↔partner reimbursement copies its date, description, category and period into the payer's append, the one sync proposed at that position in `aiOperations` and never a row added in the editor, unless that op has started writing), reject, candidates (the tab's last 200 rows through `rankCandidates`), dismiss, "Add to budget" (`addFromEmail`: suggestion first with the fixed ID `manualSuggestionIdFor`, then the versioned email update; a Dismiss that wins rejects the new suggestion; the suggestion is re-read after the link and a leftover already approved or rejected gets its email resolved; [ADR-0025](adr/0025-add-to-budget-from-an-email.md)), raw email (only from the email's own blob keys), tab metadata (the Category and Method lists from `loadTabLists`, §2), rules, Sync now and its status.

## 7. Frontend

- **Stack**: Vite, React, TypeScript (strict), React Router, TanStack Query, openapi-fetch, Tailwind CSS with shadcn/ui components on Radix ([ADR-0021](adr/0021-shadcn-ui-tailwind.md)), Sonner toasts.
- **Theme**: the blue-washed page, card, popover and accent colors are defined in the shared Tailwind/shadcn theme tokens in `apps/web/src/index.css`; list cards and the open pane sit on a card surface, shared by suggestions and emails through `src/lib/card-styles.ts` (`LIST_CARD`, `PANE_CARD`; issue #24), so Inbox, Needs attention and History look alike; the Rules versions use `LIST_CARD` too, and the rules text box, which sits on the page rather than in a card, gets `bg-card`.
- **Layout**: laptop first (owner decision D1, Stage 7a): from 768 px wide, the inbox list and the open suggestion (`/suggestions/:id`) sit side by side; below that they are separate screens with a back link. Buttons for every action. Keyboard shortcuts are a v1.1 candidate (IMPLEMENTATION_PLAN Stage 10).
- **API client** (`src/api/`): openapi-fetch typed by the generated `paths`; every non-GET request carries `X-Requested-With: budget-helper`; every response is parsed with the contracts' zod schemas (`unwrap`), and errors become `ApiRequestError` (status, code, `Retry-After`). A 401 anywhere shows the sign-in page, which links to `/api/auth/google/start` and never redirects by itself. **Tab names** come from `useTabLabels()` (`queries.ts`; `tabLabels` in `format.ts`): "Spending", "Calcio", "MFA money", and for `partner_spending` the `partnerTabLabel` of `GET /sync/status` (default "Partner spending" while it loads), never a constant in the bundle. Pure helpers (`changes` in History's diff, `writtenRows`) take the labels as an argument; the approve/retry toast reads the cached sync status.
- **Optimistic updates** (`src/api/queries.ts`): approve and reject remove the suggestion from every cached list at once and put it back if the API refuses; Save changes shows the new operations at once and rolls back the same way. After any refusal (`version_conflict`, `sheet_busy`, `invalid_state`) the suggestion is re-read and a toast says what happened. Approve and retry answer 200 either way: the toast says where the rows went, or the `publishError` in plain words. **One write per suggestion at a time**: approve, save, reject, retry and pick-row share a mutation key (`['write', id]`), and while any of them runs every action button and field for that suggestion is disabled (including Retry in the strip) and the suggestion isn't refetched, so the editor can't be remounted under a running publish; result toasts are raised by the mutations themselves, so they appear even if the screen changed. If the tab lists (`/meta/tabs`) can't be loaded, Approve stays blocked with the error and a Try again button. Rejecting a `publish_failed` suggestion names the rows it already wrote (they stay in the sheet).
- **Screens**:
  - **Inbox** (7a): pending suggestions as cards (tab badge, date, description, amount, method, warnings, confidence). **Ask partner** (item 4 before Stage 8, ADR-0026): a flagged card carries the label (`partnerReviewLabel` from `GET /sync/status`); a toggle chip "<label> (N)" above the list switches to `?ask=partner` (`GET /suggestions?askPartner=true`), which is kept while opening cards and moving on, so the partner can bookmark it. In the editor, the label's button flags a pending suggestion with an optional question (disabled while the form has unsaved edits, since the flag changes the version); a flagged one shows the question in a banner and **Done, submit review**, which PATCHes unsaved edits first, then clears the flag with an optional reply and moves on. History lines stay generic ("Flagged for review: Question …", "Review submitted: Reply …"; owner wording after Stage 8). Above it, a "Needs a retry" strip (7a): `publish_failed` with the reason and Retry, and `publishing` left by a crash with Retry once its `updatedAt` is over 2 minutes old (nothing resumes it automatically, ADR-0020).
  - **Suggestion editor** (7a): fields generated per tab (spending: Date · Description · Category · Method · Price · Period; calcio: Date · Duration · Location · Price · Notes · Period); calcio's Location picks from the past year's venues (`locations` from `GET /meta/tabs`, most recently used first) or takes a new one: `PickField`'s `allowNew` adds "+ New location…", which turns the field into a text box with "Back to list", and a value not in the list shows marked "new" (Stage 5c; the only other field with `allowNew` is the MFA tab's Who Paid); calcio Notes is a multi-line box that grows with the text up to about 12 lines, then scrolls. Category and Method are **strict picks** from `GET /meta/tabs`, which are the sheet's dropdown options when the tab has them (§2), so the picker offers exactly what the sheet accepts (a value not in the list, e.g. a `new_category` from the AI, must be replaced; only an empty list, the sheet unreadable, accepts any value). Amounts go through `parseMoneyToCents`; rows are checked against the strict row schemas before sending. Approve sends the edited operations only if something changed (the button then reads "Approve with changes"; what's on screen is what's published); Save changes (PATCH: keeps the edit on the server without publishing), Discard, Reject (optional note). Leaving a suggestion with unsaved edits asks first: another card or link → "Discard your changes?" (Keep editing / Discard changes; React Router's `useBlocker`, so the app uses a data router), a reload or closing the tab → the browser's own prompt. Moving on after Approve with changes or Reject doesn't ask, nor does leaving while a write to the suggestion is in flight (the edits are already on their way; a failed Save says "Your edits weren't saved"). The browser's reload/close prompt still appears then. **Sign out** with unsaved edits asks "Sign out and discard your changes?" (it doesn't navigate, so the editor reports its unsaved edits to the header through `UnsavedEditsContext`); signing out drops every cached response. A suggestion that has no operations offers "Add row" (unknown card, fallback `draft`; a pending `manual` suggestion opens with that row already added, which counts as its starting point, not an unsaved edit, and Approve always sends what's on screen when nothing is stored). **Several rows** (issue #39, [ADR-0031](adr/0031-several-rows-per-suggestion.md)): every pending suggestion has "+ Add row", which adds a row at the end copying the last row to add except its tab and price (left blank, owner decision; `addedRowDraft`). "Remove row" is offered on a row to add unless it is the last row left or an adjust comes after it (`canRemoveRow`); adjusts are never added or removed. Edits keep each adjust's picked row by position (`withStoredRowRefs`), so these two rules are what keep every adjust at its index. A split of a card purchase or plain Venmo payment shows "Rows total $X · email amount $Y" (amber when different, never a blocker). **MFA money rows** (issue #40, ADR-0032): picking "MFA money" as a row's tab shows Item · Date · Price · Who Paid · the three owes fields (labelled with `mfaOwesHeaders` from `GET /sync/status`, through `useMfaPeople`) · notes. Who Paid picks one of the three people or "+ Someone else…" (typed), defaulting to the default payer. "Split between" checkboxes (all ticked) and **Split price** fill the owes fields (`splitFields` → `mfaSplit`), overwriting them; it is disabled until the price is an amount, Who Paid is one of the three, and two people including someone besides the payer are ticked. `changeTab` carries the date, price and description (as Item) into an MFA row, or a missing price from the row before (`priceBefore`); MFA rows don't count toward the rows total (`countsTowardTotal`). Reimbursements: top-5 candidates or a typed row number → `pick-row` (not while the form has unsaved changes); Approve stays disabled until every adjust has a row. A `publish_failed` suggestion is read-only except re-picking an unwritten adjust's row, then Retry.
  - **Navigation** (7b): Inbox · Needs attention (with a count of what's waiting: emails not dismissed plus publishes needing a retry; `50+` when a list has more pages) · History · Rules, for every user.
  - **Email viewer** (7b, `features/email-viewer/`): in the open suggestion's pane ("Show email" per source email, fetched only when opened) and in Needs attention / History, not a drawer. Tabs HTML · Text · Headers, each part fetched when its tab opens (`GET /emails/{id}/raw`; a missing part says so, and a text-only email opens on Text). The HTML goes into an `<iframe sandbox="" srcdoc>` built by `emailSrcdoc` (`srcdoc.ts`, DESIGN §13): a CSP first in `<head>`, links made inert (the address kept as a tooltip; owner decision D3), and the email's scripts, `<base>`, `<meta>`, `<link>`, `<template>`, nested frames and SVG animation removed, in two passes (DESIGN §13 has the list). Headers are the stored `headers.json` (From, To, Subject, Date, received, labels).
  - **Needs attention** (7b, `features/attention/`, `/attention`): the "Needs a retry" strip, then **Couldn't be read** (`unreadable`: placeholders for messages sync gave up on, §6.2; item 3 before Stage 8), **Not recognized** (`unparsed`) and **Ignored by the app** (`ignored`: Venmo requests and statements), each `GET /emails?dismissed=false` (exact: `byWaiting`, §4). A "Couldn't be read" email has no content to show: its row and open pane say when sync gave up and why (the failed step and code), with **Open in Gmail** (`https://accounts.google.com/AccountChooser?Email=<gmailAccount>&continue=https://mail.google.com/mail/%23all/<messageId>`, with `gmailAccount` from `GET /sync/status`: Google's account chooser picks the budget inbox by address, then opens the message, however the browser's accounts are ordered; new tab, `noreferrer`) and Dismiss. Checked by hand: Gmail ignores `authuser=` and `/mail/u/<address>/`, and the `/mail/u/<N>/` numbers follow sign-in order, so neither is used. The section is hidden while it has nothing; there is no viewer, since nothing is stored. Owner rule: every email that reaches the budget inbox is seen in the app, so an email leaves this screen only by **Dismiss** (asks first, saying what will happen in Gmail per `resolveAction` from `GET /sync/status`; `POST /emails/{id}/dismiss` with its version, which labels or trashes it, or under `none` only logs it). The open email (`/attention/emails/:messageId`) says why it has no suggestion: from its `disposition` and `parserId`, plus for an unparsed one its stored `noSuggestion` (e.g. "The AI couldn't read it: the API key was rejected (expired or revoked)."; item 7 before Stage 8); emails stored before that keep a general sentence. An unparsed or ignored one has **Add to budget** (item 5 before Stage 8, ADR-0025; `write` only, no confirmation since nothing happens in Gmail or the sheet yet): `POST /emails/{id}/suggestion`, then the new `manual` suggestion opens in the same pane (`/attention/suggestions/:suggestionId`, the nav stays on Needs attention) with the usual `SuggestionPane`, its email shown open and its row already added from the `draft` (prefilled date and price); approve or reject returns to `/attention`, and leaving the untouched form doesn't ask (the suggestion waits in the Inbox). A refusal re-reads the email and says why in a toast. The list drops a dismissed email at once and puts it back if the API refuses (`version_conflict` re-reads).
  - **History** (7b, `features/history/`, `/history?show=published|rejected|dismissed`): published and rejected suggestions (newest first), opened read-only in the inbox's pane (`/history/:id`), and dismissed emails (`GET /emails?dismissed=true`, `/history/emails/:messageId`, who dismissed it and when). Every open suggestion, pending ones included, shows its interaction log: action, who, when, the reject note, and for an edit or an approve with changes "what changed" per field (`Price: $42.17 → $38.50`, `diff.ts`; an MFA row's owes amounts are named by column, "Owes (column E)", since the headers name people).
  - **Sync** (7a): status chip ("Synced 12 min ago · 3 pending", amber when the last run failed, the last success is over 2 h old, or `lastAiIssue` is set: then "· AI unavailable", "· AI errors" or "· AI limit reached", with the sentence on hover; item 7 before Stage 8) + "Sync now" (a `429` says how long to wait, from `Retry-After`); lists are re-read when a run finishes. `AiIssueBanner` (`features/sync/`) above the Inbox and Needs attention lists only for a problem the owner must fix (`http_400/401/403/404`: key, credit or spend limit, model ID), saying what to check and when it was last seen (owner decision D3).
  - **Rules** (7b, `features/rules/`, `/rules`): the active text and every version (`GET /rules/versions`; a version opens read-only). Everyone sees them; only `admin` edits and saves (owner decision D4), with the UTF-8 size shown against `MAX_RULES_BYTES`. `PUT /rules` carries no "based on" version, so Save first re-reads the active version and, if someone saved a newer one meanwhile, asks before replacing it ("Save mine anyway"). Unsaved text is guarded like the editor's (in-app dialog, browser prompt, Sign out asks).
- **Permissions**: a user without `write` sees everything with the fields disabled and no action buttons; the API checks again on every request.

## 8. Configuration

All config is read once by `packages/adapters/src/config.ts`, validated with zod, and fails fast with a clear message. Locally it comes from `.env` (or another file with `--env`: `.env.prod-local` for the real sheet, `.env.aws` for the AWS tables from the laptop). On AWS, each Lambda's environment holds only what CDK derives (tables, bucket, function name, `SSM_PREFIX`), and the rest is read once per cold start from SSM SecureStrings under `/budget-helper/prod/<shared|api|sync>/`, the API Lambda reading `shared` + `api` and the sync Lambda `shared` + `sync` (`loadLambdaEnv`, `AWS_PLACEMENT` in `packages/adapters/src/aws-env.ts`; `pnpm ssm:put` writes them; [DEPLOY](DEPLOY.md), ADR-0029). Three keys are read only by the CDK app from `.env.aws`, never by a Lambda: `ALARM_EMAIL`, `WEB_DOMAIN` (the custom domain; `APP_BASE_URL` must then be `https://<WEB_DOMAIN>`) and `GITHUB_REPO` (the Deploy stack's trust); in GitHub Actions the first two come from repository secrets (ADR-0030). See [.env.example](../.env.example) for the full list.

## 9. Observability

- JSON logs with a `requestId`/`runId` on every line (`jsonLogger`, which logs only the fields passed to it; no pino, ADR-0029). On AWS, CloudWatch Logs keep them 30 days.
- Sync run summary log: counts of messages seen, stored, ignored, suggestions created, errors.
- CloudWatch alarms (Stage 9a, emailed through SNS to `ALARM_EMAIL`; RUNBOOK "Alarms"): `SyncErrors` (sync Lambda errors ≥ 1 in 1 hour, timeouts included), `SyncStale` (the `BudgetHelper/SyncSucceeded` metric, which the sync Lambda emits as an EMF log line after a run that completed and advanced the cursor, sums < 1 over 2 hours; no data counts as stale), `ApiErrors` (API Lambda errors ≥ 1 in 1 hour, e.g. a config error at cold start) and `Api5xx` (≥ 5 in 1 hour).
- UI shows "last successful sync" so staleness is visible.

## 10. Testing strategy

| Layer | Tooling | What |
|---|---|---|
| Domain | Vitest, run twice with host `TZ=Pacific/Kiritimati` (UTC+14) and `TZ=Australia/Lord_Howe` (half-hour DST), so any use of host-local time fails | parsers (golden tests on scrubbed fixtures, loaded with `import.meta.glob` since the domain does no file I/O; edge cases on synthetic messages), routing, dedupe keys, candidate ranking, the reimbursed-row check, calcio (lead-in cut, date and duration checks, venue lookup, Location list), money/date utils, tab row formatting |
| App services | Vitest + in-memory fakes of all ports | sync idempotency, cursor fallback, publish resume, resolve rules (every situation in all three modes acts on the same messages), version conflicts |
| Adapters | Vitest + DynamoDB Local; Gmail/Sheets through the real client libraries over a fake `fetch` with synthetic responses in Google's shapes (`google/fake-google.ts`); live tests (`*.live.test.ts`, `pnpm test:live`, `LIVE_TESTS=1`) | repo behavior; history paging and fallback, MIME decoding, resolve per mode (label lookup/create, 409 race, stale label ID); sheet header/next-row/write/read, no values in errors; publish resume after a simulated crash on a throwaway dev-sheet tab (`publish.live.test.ts`) |
| API | Vitest calling `app.request()` (Hono), with app-services' in-memory fakes (`testing`) behind the routes | authz matrix, CSRF, validation, error codes, approve → one row, Retry-After |
| Web | Vitest (jsdom) + React Testing Library + MSW, synthetic data only; an unhandled request fails the test | the form model (amounts, strict picks, tabs, drafts), the client (CSRF header, error codes, contract checks), sign-in gate and 401, inbox, approve/edit/reject request bodies, optimistic removal and rollback on `version_conflict`, `sheet_busy`, `publish_failed`, candidate picking, retry of stuck publishes, Sync now and `Retry-After`, Needs attention → Add to budget (the form in the same pane with its row prefilled, the approve body, back to Needs attention; no leave prompt when untouched; refusals; who sees the button), Ask partner (the configured label on cards and the chip, the filter in the URL, the flag and hand-back bodies, hand back saving edits first, a reader sees no buttons, the history lines), AI health (the chip's text and color per `lastAiIssue`, the banner only for problems to fix, Needs attention's reason per `noSuggestion`), calcio Location (the venues in order, "+ New location…" typed and approved, a guess marked new, no other dropdown offering a new value), several rows (the added row's blank tab and price, which rows can be removed, the total against the email amount, both rows in the approve body), MFA money rows (moving a row there, the owes labels from the sync status, Split price for three and for two people, left out of the total, the approve body) |
| E2E | Playwright (Chromium, `pnpm e2e`, its own CI job) against the e2e API: the real `createApp` over app-services' in-memory fakes with a synthetic seed, `NODE_ENV=test` ([ADR-0022](adr/0022-e2e-against-in-memory-api.md); LOCAL_DEV "End-to-end tests") | sign-in (`POST /api/auth/test-login`), approve, edit then approve, a purchase split into rows on both spending tabs, a purchase plus an MFA money row filled by Split price (the A–H row in the fake sheet), reject with a note, reimbursement (pick row → the row's price goes down), the email viewer in a real browser (sandbox, every remote load blocked by the CSP, inert links), Needs attention → Dismiss → History, Needs attention → Add to budget → approve (the row in the fake sheet), Ask partner (flag, the filtered list with the e2e API's label "Ask Partner Name", hand back with an edit, approve), rules save (admin) and read-only (reader); rows checked in the fake sheet |
| AI eval | `pnpm eval` (`scripts/eval.ts`) | runs the Claude suggester, with the real rules and dev-sheet context, over: the parser fixtures with an owner-written `enrichment.expected.json`, the published suggestions in the local DB, the synthetic unparsed emails in `scripts/eval/fallback-cases.json` (scored on the final draft), and the calcio fixtures' `extraction.expected.json` plus the synthetic logs in `scripts/eval/calcio-cases.json` (scored on the final row: date, duration, team, notes after the lead-in cut; `--only calcio`). Reports agreement per field. `--fake` runs offline. At most the 50 most recently published suggestions are used, so a run is bounded (about 30 + 50 calls; not counted in the daily AI limit). Not part of CI (costs Anthropic API tokens, about $0.10 per full run at Haiku 5.5's price; DESIGN §12). |

**Live Google tests** run only via `pnpm test:live`, never in `pnpm test` or CI, and refuse to start unless `LIVE_TESTS=1`. They read the repo's `.env` only, never `--env` or `.env.prod-local`; only `LIVE_TESTS` itself may come from the shell. The Sheets tests abort unless the spreadsheet's title contains `(dev)`, write only to a throwaway `bh-live-<ulid>` tab that they delete afterwards, and only read the real tabs (header check). The Gmail tests are read-only, with `GMAIL_RESOLVE_ACTION` forced to `none`; one compares the listing search with and without `-label:processed` (it must hide nothing while the label is missing). Assertions compare booleans, counts and synthetic values, so no email or sheet content is printed.

**DynamoDB integration tests** (`packages/adapters/src/dynamo/testing.ts`) run against `DYNAMODB_TEST_ENDPOINT` (default `http://localhost:8000`, must be localhost), with dummy credentials and never `.env`. Each test file creates its own tables under a random `bhtest-<ulid>-` prefix and drops them afterwards, so `bh-dev-` data is never touched. If DynamoDB Local isn't running, `pnpm test` skips them and prints one notice. CI runs DynamoDB Local as a service container with `DYNAMODB_TESTS=required`, where an unreachable endpoint fails the run.
