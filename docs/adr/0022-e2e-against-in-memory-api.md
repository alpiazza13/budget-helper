# ADR-0022: End-to-end tests run against an in-memory API, not the real wiring

- Status: accepted
- Date: 2026-11-25

## Context
Stage 7b adds Playwright e2e tests ("sign-in, approve, edit, reject, reimbursement" in a real browser). Something has to answer `/api`. The real local API (`pnpm dev:api`, `apps/api/src/wiring.ts`) is wired from `.env` to the real Gmail (budget inbox), the dev spreadsheet and DynamoDB Local, and has no switch for fake Google adapters. CLAUDE.md rule 3 forbids tests writing to the real spreadsheet or trashing real mail, and the stage plan asks for "the local stack with fakes".

## Decision
A separate entry point, `apps/api/src/e2e/server.ts`, builds the **real `createApp`** (every route, session cookies, CSRF, permissions, `ReviewService`, `PublishService`) over app-services' in-memory fakes (`testing`: `FakeSheetBook`, `FakeMail`, fake repositories, `FakeLock`) and a synthetic seed (`seed.ts`), with `NODE_ENV=test` so `POST /api/auth/test-login` exists. It adds two control routes outside `/api`, served only on its own port: `POST /__e2e/reset` and `GET /__e2e/sheet`. Playwright starts it (8788) and Vite (5174, `API_PROXY_TARGET`), runs Chromium with one worker, and resets before each test. CI runs it as its own job (owner decision D2).

## Alternatives considered
- **The real `pnpm dev:api` with `NODE_ENV=test`**: realistic, but it needs the owner's credentials, writes to the dev sheet on every run, leaves data behind and can't run in CI.
- **Config switches for fake adapters (`SHEETS=fake`, `GMAIL=fake`) in the real wiring**: one code path, but a fake that a config value can turn on is a footgun in production config; the e2e server is never imported by `server.ts` or the Lambda.
- **DynamoDB Local behind the e2e API**: closer to production for persistence, but needs Docker in CI for this job, and the repositories already have their own integration tests.

## Consequences
- e2e is fast (about 10 s), deterministic, needs no secrets or Docker, and can't touch real data.
- It does **not** cover the adapters (DynamoDB repositories, Google Sheets and Gmail): their integration tests and the live tests (`pnpm test:live`) still do. A bug that shows only with the real adapters behind the API is found by the owner's local check (`pnpm dev`), not by e2e.
- The in-memory fakes must keep behaving like the real stores where the UI depends on it (e.g. lists newest first, the `dismissed` filter). They return one page with no cursor, so "Load more" is covered by the web unit tests, not e2e.
- The seed is synthetic (placeholder names, addresses and card digits, CLAUDE.md rule 1).
