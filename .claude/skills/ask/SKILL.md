---
name: ask
description: Read-only Q&A about this repo — how something works technically, why it was built that way, where it lives in the code. Answers from the code with file:line references, checks the docs against the code, and can run a test or a throwaway script on synthetic data to show real behavior. Never edits, commits or touches real data. Use when the owner says /ask, or asks a question about the codebase without asking for a change (e.g. "how does sync avoid duplicate rows?", "what happens when a Venmo email has no date?", "why do we use integer cents?"). If the owner reports a bug or asks for a change, use /implement instead.
argument-hint: "<question about the codebase>"
---

# /ask — questions about the codebase, read-only

The owner's question is in the arguments (free text). Follow-up questions in the same session are handled the same way. CLAUDE.md's hard rules apply throughout (privacy, never touch the real spreadsheet or trash real email, no secrets in output). Refer to the partner only as "partner".

## 1. Read-only, always
- **Never** edit or create tracked files, commit, `git switch`, stash, create branches or worktrees. This session may run in the main folder while other `/implement` sessions work in their worktrees (ADR-0033); leave it exactly as you found it.
- **Allowed**: reading files, `grep`, `git log` / `show` / `blame` / `diff`, `gh issue view` / `gh pr view` / `gh pr diff`.
- **The only commands you may run** to show behavior: `pnpm vitest run <path> [-t "<name>"]`, `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm config:check` (it reads `.env` but prints only each key's status, never a value) and a throwaway script per section 3. **Any other `pnpm` script is off-limits**, even one that looks read-only: many write files, DynamoDB, the sheet, S3 or SSM, read the inbox, or call the AI. No calls to Gmail, Sheets, AWS or the Anthropic API, ever.
- **No real data**: not local DynamoDB, the dev sheet, the inbox or anything on AWS. If the question is about data ("how many emails are unparsed locally?"), say which existing command or app page shows it (e.g. LOCAL_DEV, RUNBOOK) and let the owner run it.
- If the question turns into a change request ("ok, fix that"), don't start it here: offer to open a GitHub issue (`gh issue create`, with the owner's yes) or to switch to `/implement`.

## 2. Find the answer
1. **Read only what the question needs.** CLAUDE.md is already loaded. Read the headings of `docs/DESIGN.md` and `docs/ARCHITECTURE.md` (`grep -n '^#'`), then the sections that touch the question. Open other docs (`PARSERS.md`, `LOCAL_DEV.md`, `DEPLOY.md`, `RUNBOOK.md`, `SETUP.md`) and ADRs only when those sections point to them or the question is about them. Don't read everything up front.
2. **The code is the answer; the docs are the intent.** Find the code that actually runs (`grep`, then read it) and its tests, which are often the clearest statement of an edge case.
3. **Check the docs against the code.** When they disagree, say so plainly, with both references (e.g. "DESIGN §7 says X; `packages/…/SyncService.ts:212` does Y"), and say which one you think is wrong. Don't fix it; offer an issue.
4. **For "why" questions**, look for the decision: an ADR (`docs/adr/`), the IMPLEMENTATION_PLAN "Built; notes" paragraphs, CHANGELOG lines, `git log -S` / `git blame` on the line, and the PR it came from (`gh pr view`).

## 3. Showing behavior (read-only runs)
When seeing it run answers the question better than reading the code (an edge case, "what happens when…"), run it:
- **An existing test**: `pnpm vitest run <path>` (optionally `-t "<test name>"`). Show the relevant output.
- **A throwaway script** for a case no test covers: write it as a dotfile under `scripts/` with a unique name, since other sessions may share the folder (e.g. `scripts/.ask-<random 6 characters>.ts`; `scripts/` is where the workspace packages resolve), run it with `pnpm tsx` **from the repo root**, and delete it **in the same command** (`…; rm scripts/.ask-….ts`). Afterwards check `git status --short` shows nothing of yours left behind. Feed it **synthetic input only**: existing fixtures under `packages/domain/test/fixtures/` or values you make up with placeholders (`1111`, `you@example.com`, "partner"). Import only pure code (`domain`, `contracts`) or adapters with in-memory fakes, never a real Google/AWS/Anthropic client. It must not read `.env`.
- Say what you ran and why before showing the result.

## 4. Answer
Follow the "Writing for the owner" style from `/implement`, adapted to answers:
- **Lead with the direct answer** in a sentence or two, then the detail.
- **Reference the code** as `path:line` for every claim about behavior.
- **A concrete example**: walk a realistic (placeholder) email, sheet row or request through the code path, step by step.
- **Explain jargon** in plain words (zod, schema version, idempotency key, …) the first time it comes up.
- **Say how sure you are**: "I read this in the code" versus "I'm inferring this; I didn't find where X happens". Never present a guess as a fact.
- **Note anything surprising** you found on the way (a doc that's out of date, a possible bug, a TODO), and offer an issue for it, without fixing it.
- Keep it as short as the question allows; a diagram (a small ASCII flow) helps for multi-step paths like sync → suggestion → publish.

Then wait for the next question.
