# ADR-0033: Parallel sessions work in git worktrees with slots

- Status: accepted
- Date: 2026-12-07

## Context
The owner wants to run several `/implement` sessions at once on one laptop. Until now each session branched in the one checkout and shared everything local:
- **The working folder.** One session's `git switch` changed the files under another's edits.
- **DynamoDB Local.** One `bh-dev-` set of tables: a `db:reset` or sync in one session changed what another was checking.
- **Ports.** API 8787, the web app 5173, and the e2e servers 8788 and 5174, which Playwright reuses locally when it finds them running, so one branch's e2e could test another branch's code.
- **The dev spreadsheet.** Two writers can both pick the same "next empty row" (`findNextEmptyRow`), and one overwrites the other.
- **The real inbox.** Under `GMAIL_RESOLVE_ACTION=label`, one session's sync hides mail from every other session's listings (`-label:processed`).
- **Numbered files.** Every PR adds a CHANGELOG line, and two sessions can claim the same ADR or migration number.

## Decision
- **Every `/implement` works in its own worktree**, created at the start of Phase 3 by `pnpm worktree:new <branch>` under `.claude/worktrees/<branch>` (gitignored), on a new branch from `origin/main` (`--no-track`), then entered with Claude Code's `EnterWorktree`. Phases 0–2b run in the main folder, which always stays on `main`. The owner keeps typing `/implement …` as before (owner decision: automatic, not a flag or a second skill).
- **Slots.** Each worktree takes the lowest free slot 1–9 (`.worktree-slot`). The main folder is slot 0 and keeps today's settings.
  - Tables: `<prefix>wt<n>-`, e.g. `bh-dev-wt2-`.
  - Ports: API `8787 + 10n`, e2e API `8788 + 10n`, e2e web `5174 + 10n`.
  - Formula: `slotPorts` in `scripts/lib/worktree.ts`, repeated in `apps/web/vite.config.ts` (the dev proxy) and `apps/web/e2e/ports.ts`.
- **Slots are claimed atomically**, with a `wx` file per slot in `.git/bh-locks/`, before the slow `git worktree add`, so two sessions starting together never share one. `worktree:remove` releases the claim; a claim whose folder is gone and that's over 10 minutes old is taken over.
- **The worktree's `.env` is generated**: a copy of the main `.env` with `TABLE_PREFIX`, `API_PORT`, `GMAIL_RESOLVE_ACTION=none` and `SUGGESTER=fake` changed, mode 0600. The generator checks the result parses to those values, so a key listed twice can't undo them. `secrets/` and `.claude/settings.local.json` are links to the main folder's. A copy, not a loader that layers files, so no `.env` reader changes. It goes stale if the main `.env` changes during the branch's life: `pnpm worktree:env <branch>` regenerates it in place. A missing key also shows in `pnpm config:check`, but a changed value doesn't.
  - **Fake AI by default:** the daily AI limit is counted in each slot's own tables, so real AI in every worktree would multiply it. `worktree:new --real-ai` (or `worktree:env <branch> --real-ai` for a branch in progress) keeps the main `SUGGESTER` for a task that needs it, and that slot then has its own daily limit on top of the main one, still under the Console cap. `pnpm eval` ignores `SUGGESTER` and needs the main tables' rules and examples, so in a worktree it runs with `--env <main folder>/.env`.
  - `worktree:remove --drop-tables` deletes tables only when they are provably the slot's own (`<prefix>wt<slot>-`).
- **New tables get the migrations recorded** (`pnpm migrate` right after creating them; each is a no-op on empty tables), like `.env.prod-local`'s setup. Otherwise a later branch's `pnpm migrate` in that slot would replay every old migration.
- **New tables start with only the Users allowlist** copied from the main tables (owner decision): no email, suggestion or memory data, so each branch starts clean and stored email content isn't duplicated.
- **The dev web app stays on 5173 in every slot** and runs in one place at a time (owner decision): Google sign-in returns only to that address. Vite's `strictPort` already refuses a second one; no lock needed. Agents rarely need it: the e2e tests use their own ports and a fake sign-in.
- **The dev sheet has an advisory lock**, `pnpm devsheet:lock take|release|status`. It's a file in `.git/bh-locks/`, shared by all worktrees and created atomically (`wx`). The skill takes it before live tests or publishing locally. It's an agreement between sessions, not enforced by the app.
- **Gitleaks in a worktree** covers the main folder's env files too: `pnpm secrets:gitleaks` reads them, and the pre-commit hook fails closed when one is newer than the rules. The worktree doesn't have `.env.aws`, but its values must still never be committed from there.
- **Shared numbers:** before every push, merge `origin/main` into the branch (never rebase). Check ADR and migration numbers against open PRs.

## Alternatives considered
- **A second skill (`/implement-parallel`).** Mostly a copy; the two would drift.
- **A flag, or starting sessions with `claude -w`.** Forgetting it once brings back the clobbering. The skill still handles a session started with `-w`, without a slot.
- **A web port per slot**, adding each to the Google OAuth client. That's more Google setup for something rarely needed at the same time.
- **A dev-sheet copy per slot.** Truly parallel, but each copy needs setting up, sharing with the service account and keeping in step.
- **Sharing DynamoDB with rules ("no `db:reset` while another session runs").** Only as safe as the rules are followed.

## Consequences
- **What changes for the owner.** A branch is checked in its worktree (`cd .claude/worktrees/<branch>`), not with `git switch`. After a merge, `pnpm worktree:remove <branch>` (optionally `--drop-tables`) cleans up.
- **Setup cost.** Each worktree has its own `node_modules` (`pnpm install`, linked from pnpm's store) and its own tables. To test with data, a worktree syncs it itself.
- **Nothing deployed changes.** The Vite change affects only the dev server, and the build output is the same.
- **To watch:** whether Claude Code's saved memory still loads after `EnterWorktree`. A session starts in the main folder, so memory is loaded before it moves. Also, the slot formula lives in three places.
