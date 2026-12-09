# CLAUDE.md — rules for working in this repo

Read [docs/DESIGN.md](docs/DESIGN.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before making changes. Work stage by stage per [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).

## Hard rules
1. **Privacy.** Never write the partner's name, the partner tab title, card numbers or last-4 digits, real email addresses, or the spreadsheet ID into any tracked file: code, tests, fixtures, docs, comments, commit messages. Refer to her only as "partner". Read such values from config (`packages/adapters/src/config.ts`). Use placeholders in examples (`1111`, `you@example.com`).
2. **Fixtures** must be synthetic or produced by `pnpm fixtures:scrub` and reviewed. Never commit anything from `fixtures-raw/`.
3. **Never write to the real spreadsheet or trash real email from tests or local dev.** Local dev uses the dev spreadsheet and `GMAIL_RESOLVE_ACTION=none` or `label` (labeling real mail `processed` is allowed; owner decision, [ADR-0023](docs/adr/0023-resolve-action.md)), never `trash`. The one exception is the Stage 8 cut-over's separate `.env.prod-local` (real sheet, `label`; `trash` only if the owner turns it on, [ADR-0028](docs/adr/0028-keep-label-trash-opt-in.md)), set up by the owner. Live tests always use `none`, run only with `LIVE_TESTS=1` and only against the dev sheet.
4. **Amounts are never produced by the LLM** for known senders. Parsers extract facts; the LLM fills judgment fields only.
5. **Money is integer cents** internally. Dates are local `YYYY-MM-DD` in `America/New_York`.
6. **Sheet writes touch only the tab's registered columns** (A–F; A–H for the MFA money tab, [ADR-0032](docs/adr/0032-mfa-money-tab.md)), with a header check first. Never use `values.append`. The one structural change allowed: adding blank rows at the bottom of a full tab so the next row exists ([ADR-0017](docs/adr/0017-grow-full-tabs.md)).
7. Respect the dependency rule: `domain` has no I/O and imports only `contracts`.
8. Don't log email bodies, prompts, completions, descriptions or partner identifiers. One exception (owner decision, Stage 6a): the API's sign-in events (`auth.login.allowed`, `auth.login.denied` with reason `not_allowlisted`) log the email address from the verified Google ID token, but only when Google has verified the email (an `email_unverified` denial logs no address), so the owner can see who signs in or is turned away (DESIGN §13). Nothing else logs addresses.
9. You may read `.env` when debugging, but run `pnpm config:check` first. Never copy real `.env` values into tracked files or commit messages, and never print secrets (tokens, client secrets, the JWT secret, keys) in output. Don't open `secrets/`.

## Every change
- `pnpm typecheck && pnpm lint && pnpm test` must pass.
- If you changed an API route: `pnpm gen:openapi` and commit the generated client types.
- Update docs **in the same change**: affected sections of DESIGN/ARCHITECTURE, LOCAL_DEV/SETUP/DEPLOY/RUNBOOK if commands or setup changed, PARSERS.md for parser changes.
- A significant or hard-to-reverse decision gets a new ADR in `docs/adr/` (copy `0000-template.md`).
- Add a line to `CHANGELOG.md`.
- Nothing is pushed unreviewed: run the reviewer agent (`subagent_type: "reviewer"`) on all unreviewed commits before every push to a PR branch. Spending, credentials/IAM, privacy (incl. fixtures) and data-safety commits are reviewed as soon as they're made; docs-only and plain data commits may share a review run with others. Details: `/implement` Phase 4 step 4.

## Git workflow
- One branch per stage, feature or bug fix, created from an up-to-date `main`: `stage-<n>-<short-name>` (e.g. `stage-0-scaffold`), `feature-<short-name>` (no number; e.g. `feature-sheet-dropdowns`), or `fix-<short-name>`.
- Each branch is worked on in its own git worktree (`pnpm worktree:new <branch>`, then the `EnterWorktree` tool), never by switching branches in the main folder, which stays on `main`: several sessions may run at once ([ADR-0033](docs/adr/0033-parallel-sessions-in-worktrees.md)). Writes to the dev sheet need `pnpm devsheet:lock take` first.
- Use the `/implement` skill (`.claude/skills/implement/SKILL.md`) for stages, features and bug fixes: it encodes this workflow, including plan approval and the reviewer agent.
- Small commits with conventional messages; never commit directly to `main`.
- At the end of a stage: all checks green, docs + CHANGELOG updated, then open a PR (`gh pr create`) summarizing what was built and any deviations from the docs.
- Never force-push, rewrite history, or merge without the owner's approval.

## Conventions
- TypeScript strict; zod at every boundary (HTTP, DB, config, LLM output, Sheets reads).
- Tests next to code (`*.test.ts`); fixtures under `packages/domain/test/fixtures/`.
- IDs are ULIDs. Errors use the shared `{ error: { code, message, details? } }` shape.
- Conventional commit messages (`feat:`, `fix:`, `docs:`, `chore:`, `test:`).
