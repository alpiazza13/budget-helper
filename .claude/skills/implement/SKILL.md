---
name: implement
description: End-to-end workflow for implementing an implementation-plan stage, a feature, or a bug fix in this repo — read the instructions, check prerequisites, propose a plan (or reproduce the bug) and wait for approval, implement on a branch, run checks and the reviewer agent, open a PR, give the owner verification steps, and offer a commit-by-commit walkthrough. Use when the owner says /implement, or asks to implement/build/start a stage, a feature, or fix a bug (e.g. "let's do stage 2", "implement the zelle feature", "fix the venmo date bug").
argument-hint: "<stage N | path or name of a feature doc | fix: bug description>"
---

# /implement — stage, feature or bug, end to end

The owner's request is in the arguments (free text). Follow the phases below **in order**. Phases marked **STOP** end your turn: wait for the owner before continuing. Never skip a STOP because the work "looks obvious".

Throughout: CLAUDE.md's hard rules apply (privacy, never touch the real spreadsheet or trash real email, no secrets in output). Refer to the partner only as "partner".

## Parallel sessions (always on)
The owner may run several `/implement` sessions at once, all started in the main folder ([ADR-0033](../../../docs/adr/0033-parallel-sessions-in-worktrees.md), LOCAL_DEV "Parallel sessions"). So every session follows these rules, even when it looks like the only one:
- **The main folder stays on `main`.** Phases 0–2b run there, read-only for git: `git fetch` and `git pull` on `main` are fine; never `git switch`, commit, or leave edits there. Code work happens only in this session's own worktree, created in Phase 3.
- **A worktree has a slot** (1–9, in its `.worktree-slot`): its own tables (`bh-dev-wt<n>-`), API port (8787 + 10 × slot) and e2e ports, `GMAIL_RESOLVE_ACTION=none`, and `SUGGESTER=fake` unless created with `--real-ai`. Its `.env` is generated: never edit it by hand. To pick up a change to the main `.env`, or to switch the real AI on for a branch in progress (with the owner's yes), run `pnpm worktree:env <branch> [--real-ai]` from the main folder; it regenerates the file in place.
- **`pnpm eval` ignores `SUGGESTER`**: it calls the real AI unless `--fake`, even in a fake worktree. It also needs the parsing rules and approved examples that only the main tables hold. In a worktree, run it as `pnpm eval --env <main folder>/.env`: it only reads those tables, and eval counts no daily limit.
- **The dev web app (5173) runs in one place at a time**, because Google sign-in returns only there. If `pnpm dev:web` says the port is in use, find who holds it (`lsof -nP -iTCP:5173 -sTCP:LISTEN`, then `lsof -p <pid> -a -d cwd`) and tell the owner which worktree; don't stop another session's server yourself.
- **The dev sheet is written by one session at a time.** Before anything that writes it (live tests, publishing through the local app or API), `pnpm devsheet:lock take`; if another branch holds it, tell the owner who and since when, and wait. `pnpm devsheet:lock release` as soon as that step is done. `--force` only with the owner's yes.
- **Shared numbers:** before creating an ADR, migration or `*_SCHEMA_VERSION` bump, check the highest number on `origin/main` **and** in open PRs (`gh pr list`, `gh pr diff <n> --name-only`), and say in the PR if another open PR uses the next one.
- **Shared inbox and AI spend:** a worktree never labels or trashes mail. Real-AI syncs in two sessions both count against the same Anthropic spending cap; mention it when you're about to run one.

## Writing for the owner
- Every question or decision you put to the owner includes **background** (where the thing is used), a **concrete example** (e.g. a realistic sheet row or email), the **options with trade-offs**, and your **recommendation**. Explain jargon (schema, zod, render option…) in plain words. A terse one-line question is not acceptable.
- Keep status updates short; put detail where a decision needs it.

## Phase 0 — Work out what to do
1. Classify the request: **stage** (a section of `docs/IMPLEMENTATION_PLAN.md`), **feature** (a doc the owner names or wrote, usually under `docs/`), or **bug** (a description, error, failing behavior, or issue).
2. Resolve the instructions source:
   - "stage N" with no file → `docs/IMPLEMENTATION_PLAN.md`, heading `## Stage N`. N may be a sub-stage (`5a`). If the stage is split into sub-stages and the owner named the parent ("stage 5"), ask which sub-stage; don't build several in one PR.
   - A path, with or without a section → that file/section.
   - A loose name ("the zelle doc") → search `docs/` (file names and headings).
   - Several matches or none → ask the owner which one. Don't guess.
3. Read, depending on the task type:
   - **Always:** `CLAUDE.md` in full.
   - **Instructions:** the target section (or feature doc) in full. For the other stages in the plan, read **only their headings** (plus the first bullet when a heading alone doesn't say what the stage covers), enough to know what is deliberately deferred to a later stage so you don't build it now.
   - **Stage / feature:** `docs/DESIGN.md` and `docs/ARCHITECTURE.md` **in full**. The cross-cutting rules (privacy, New York dates, sheet-write safety, trashing) are spread across them and not repeated in stage sections. If the two together grow past about 1,500 lines, read their headings instead, then every section that touches the areas this task changes (plus §13 Security and privacy), and say in the plan which sections you read.
   - **Bug:** don't read the design docs in full. Find the sections that describe the affected behavior (by headings or `grep`) and read those, plus the code and tests around the reported behavior.
   - **Other docs and ADRs:** only those the instructions or the sections you read point to (e.g. `docs/PARSERS.md` for parser work, `docs/SETUP.md` for Google/AWS setup, an ADR cited for a decision you're touching). Not all of them.
4. `git fetch` and confirm the starting point: the main folder is on `main`, clean, and up to date with `origin/main` (`git pull` if only behind). If it's on another branch or has edits, don't switch or stash: another session may be using it. Report it in the Phase 2 STOP; the work itself starts from `origin/main` in a worktree either way. For a stage, confirm the previous stage or sub-stage in the plan is merged (its CHANGELOG "Stage N done" / "Stage 5a done" line is on `main`). If anything is off, report it and include it in the Phase 2 STOP.

## Phase 1 — Prerequisites
Work out what this task needs from the owner's machine or accounts **before** writing code, and check what you can:
- Toolchain: `node -v` matches `.nvmrc`; `pnpm -v`; `pnpm install` succeeds; `gitleaks version` (hooks need it).
- Config: run `pnpm config:check` (prints key status only, never values). Note which of the **missing/invalid** keys this task actually needs. Never print `.env` values; never open `secrets/`.
- Services the task needs: Docker / DynamoDB Local (`docker compose ps`), Google credentials (Gmail refresh token, service-account key file present — check existence only), the Anthropic API key (a free Models API call proves it works), AWS profile, a dev spreadsheet.
- Data the task needs from the owner, e.g. captured email samples for parsers, parsing-rules text.
- For a bug: only what's needed to reproduce it.

This phase only **finds** what's missing; fixing it happens with the owner in Phase 2b, after the plan is approved (the decisions may change what's needed). In the Phase 2 message, include a short checklist: what's missing, why this task needs it, and which phase needs it (e.g. "only for the real-inbox run in Phase 4"). Don't ask the owner to act on it yet.

## Phase 2 — Plan (stage/feature) or reproduce (bug) — **STOP**
**Stage / feature**: propose a plan:
- What gets built, package by package and file by file, mapped to each bullet of the instructions.
- Tests you'll write, especially edge cases the docs call out.
- Docs that will change (DESIGN/ARCHITECTURE sections, LOCAL_DEV/SETUP/RUNBOOK/PARSERS, CHANGELOG) and whether an ADR is warranted.
- Deviations from or gaps in the docs, and any additions you think are needed (say why).
- Points where you'll need the owner mid-implementation (e.g. reviewing scrubbed fixtures before they're committed).
- Decision questions, in the format under "Writing for the owner".

**Bug**:
1. Reproduce it first: write a failing test (or the smallest command) that shows the bug, run it and show it failing.
2. Explain the root cause, with file:line references.
3. Propose the fix, and say whether docs were wrong too.

Then **STOP** and wait for approval. If the owner answers questions without explicitly approving, confirm the final plan before starting.

## Phase 2b — Prerequisites, together with the owner — **STOP**
Once the decisions are settled, and before any branch or code, go through the prerequisites with the owner one at a time. Re-derive the list first, because the answers may have added or removed some (e.g. a decision that makes sync read the sheet adds the Sheets credentials).
1. **Do the safe local ones yourself and say so**: things that are local, non-destructive and easy to undo, e.g. `docker compose up -d dynamodb`, `pnpm db:create-tables`. Never do anything destructive (`db:reset`, deleting data) without asking.
2. **Guide the owner through the rest**, one step per message when a step depends on the one before. For each step: why it's needed (where the value is used), the exact edit or command (e.g. "in `.env`, change `SUGGESTER=anthropic` to `SUGGESTER=fake`; leave `ANTHROPIC_MODEL_ID` as is"), and what they should see afterwards. Edits to `.env` and anything that needs their login or browser are the owner's to do: suggest commands with the `!` prefix (e.g. `! pnpm gmail:authorize`). Then wait.
3. **Verify every prerequisite yourself** once the owner says it's done, and show the result as a table:
   - `pnpm config:check` for key status.
   - Value-free checks of the values that matter, printed only as booleans or counts (e.g. `suggesterIsFake true`, `trashDisabled true`). Write any temporary check script as a dotfile under `scripts/`, run it **from the repo root** (relative paths in `.env`, like the service-account key file, resolve against the working directory), and delete it in the same command. Import only packages that `scripts/package.json` depends on.
   - Read-only calls to prove credentials work: e.g. Gmail `currentHistoryId()` (token valid for the inbox), a Sheets `readHeader` on each tab compared with the tab registry (dev sheet reachable, headers match). Never write, trash, or print content, addresses, titles or IDs.
   - The state of the local data the task depends on (e.g. item counts per table, whether a sync cursor exists), so leftovers from earlier experiments don't surprise anyone later. The worktree's tables don't exist yet: they start in Phase 3 with only the Users allowlist, so say what the task will need to put in them. For example: "`pnpm sync:init --from-now` (or `--since <date>`), then `pnpm sync` in the worktree (fake AI); `pnpm rules:set <main folder>/my-rules.md` first if the task depends on parsing rules".
4. If a check fails, work out whether it's a real problem or a problem with the check itself (wrong working directory, missing package dependency) before reporting it, and say which it was. Note anything that affects the implementation (e.g. "the CLI must resolve the key path against the repo root").

Then **STOP**: report the table and anything learned, and wait for the owner's go-ahead before Phase 3. If the task needs nothing from the owner's machine or accounts, say so in one line and continue to Phase 3 without stopping.

## Phase 3 — Implement
- Create this session's worktree and move into it. Pick the branch name: `stage-<n>-<short-name>`, `feature-<short-name>` (no number; not used by an existing branch, an open PR or one named in the plan, e.g. `feature-sheet-dropdowns`), or `fix-<short-name>`. Then:
  1. In the main folder, `pnpm worktree:new <branch>`. Add `--real-ai` only if the approved plan runs a real-AI sync or the local app with real suggestions (not for `pnpm eval`: see above). Otherwise the worktree gets `SUGGESTER=fake`, because each slot counts its own daily AI limit. It creates `.claude/worktrees/<branch>` on a new branch from `origin/main` and takes the next free slot. It also generates the `.env` and links `secrets/`, then installs, writes the private gitleaks rules, creates the slot's tables and copies the Users allowlist. Show the owner its summary (slot, tables, ports).
  2. `EnterWorktree` with `path` set to that folder (absolute). From here every command runs there; never `cd` back to the main folder to work.
  3. If the session was started inside a worktree already (`claude -w`), skip both steps and branch there with `git switch -c <branch>`. That worktree has no slot or generated `.env`, so it shares the main folder's tables and ports: tell the owner.
  - If `worktree:new` fails partway, show the error, then remove what it made (`pnpm worktree:remove <branch>`) before retrying.
- Follow CLAUDE.md conventions (zod at boundaries, integer cents, New York dates, dependency rule, tests next to code).
- Before writing a helper, `grep` once for one that already does the job (by what it does, e.g. `padStart(2`, `split('@')`), and use it. If the logic you need exists only as a private copy elsewhere, move it somewhere shared and use it in both places; don't add a second copy.
- Small conventional commits that each pass the checks where practical. Never commit to `main`, never force-push.
- Update docs **in the same change** (CLAUDE.md "Every change"). If routes changed, `pnpm gen:openapi` and commit the generated types.
- **STOP mid-way** when the plan said the owner must act, e.g. **before committing fixtures**: show the owner the scrubbed files' paths, ask them to open each one and confirm no names, digits, or addresses survived. Never commit anything from `fixtures-raw/`.
- If you find the plan was wrong or the docs contradict each other, stop and ask; don't silently pick.

## Phase 4 — Verify and review
1. `pnpm typecheck && pnpm lint && pnpm test`, all green. Then `gitleaks git --no-banner --log-opts="main..HEAD"` (add `-c .gitleaks.private.toml` if that file exists).
2. Run the **reviewer agent** (`Agent` with `subagent_type: "reviewer"`). In its prompt, give it: the stage/feature/bug, the owner's decisions from Phase 2, your own design choices that deserve scrutiny, and the assumptions you couldn't verify.
3. Fix every finding you agree with, each as its own `fix:` commit (or a small group of related fixes). If you disagree with one, don't fix it; explain why in the PR and to the owner. Re-run the checks.
4. **No unreviewed code leaves the session.** This is mechanical, not a judgment call:
   - Before **every push**, also `git fetch origin main` and, if `main` moved, merge it into the branch (`git merge origin/main`, never rebase: no history rewrites). Resolve conflicts (usually `CHANGELOG.md`: keep both lines) and re-run the checks; the merge commit goes through the reviewer like any other.
   - Before **every push** to the PR branch (the first one in Phase 5, then review fixes, walkthrough additions, owner requests), run the reviewer on all commits not yet reviewed, scoped to just those commits (`git log <last-reviewed>..HEAD`), with the same context as step 2 plus what changed and why. Nothing is pushed unreviewed.
   - Commits that touch **spending** (AI calls, limits, anything billed), **credentials/IAM**, **privacy** (redaction, logging, what goes to the AI or into tracked files, **including fixtures**) or **data safety** (sheet writes, trashing, the sync cursor, stored records) are reviewed as soon as they're made, before any further work is stacked on them.
   - Docs-only commits and plain data commits (e.g. eval expectations; not fixtures, which are privacy-sensitive) may share a review run with other commits instead of getting their own, but are still reviewed before the push that carries them.
   - Fix findings as in step 3; a fix to one of the areas above is itself reviewed before it is pushed. Tell the owner each time which commits were reviewed and the verdict.

## Phase 5 — Pull request
`git push -u origin <branch>` and `gh pr create` with a body containing:
- **What was built** (by package/area).
- **Deviations / additions vs. the docs**, and owner decisions.
- **Review**: the verdict, what was fixed, and anything not fixed with the reason.
- **Unverified assumptions** and where they'll be checked (e.g. a later stage's live tests; add them to that stage in IMPLEMENTATION_PLAN).
- **Checks**: commands and results.
- **Release**: merging doesn't deploy (ADR-0030), so say whether this PR needs one:
  - **Needs a release** unless every changed file is one of these: docs (`*.md`, `docs/`), tests (`*.test.ts`, fixtures), `.claude/`, or a local-only script.
    - The Lambdas bundle `apps/` and `packages/` with every dependency, so dependency and build files count as release changes too: `pnpm-lock.yaml`, `pnpm-workspace.yaml`, the root `package.json`, `tsconfig*`. So does `infra/`.
    - Some scripts are part of the release, not local-only: `scripts/migrations/`, `scripts/deploy-check-migrations.ts`, `scripts/lambdas.ts`.
    - A change to `.github/workflows/deploy.yml` changes nothing on AWS, but needs a `diff` run to check the pipeline still works.
  - **Schema bump?** Does it bump a `*_SCHEMA_VERSION` or add a migration? Then the release follows DEPLOY "A deploy that bumps a schema version".
  - **Expected `diff`**: which stacks and resources should change (e.g. "App: both Lambdas' code only").
- End with the PR attribution line from the system reminder.

## Phase 6 — Hand-off — **STOP**
Tell the owner, concisely:
1. The PR link and a short summary (lead with what they asked for; flag anything surprising). Mention CI status (`gh pr checks`).
2. Offer the **commit-by-commit walkthrough**, and say the verification steps come right after it (the owner verifies after the walkthrough, because the walkthrough often adds commits that change what to expect). If they decline the walkthrough, go straight to "Verification" below.
3. Remind them nothing is merged; merging is theirs. Say whether merging will need a release afterwards (the PR's **Release** section, e.g. "after merging, this needs a release: code only, no migration").

## Walkthrough (when the owner accepts)
1. List the commits oldest-first in a table: #, short hash, message, size (`git log --reverse --format='%h %s' main..HEAD` + `git show --stat`). Group them, e.g. "1–6 build, 7–10 review fixes". Mention which files change more than once.
2. On each "next", show **one** commit: read its actual diff first (never describe it from memory). Then explain what it does and why, with concrete examples, then "Changed later in this PR" if a later commit revises it. End with "Any questions, or "next"?".
3. Answer questions before moving on. If you notice you said something wrong earlier, correct it explicitly.
4. After the last commit, list any small gaps you noticed and offer to fix them.
5. Then, once those are settled, move on to **Verification** (below) without waiting to be asked.

## Verification (after the walkthrough, or instead of it) — **STOP**
Give the owner the **how to verify locally** steps, re-derived from the branch **as it is now**: commits added during the walkthrough often change test counts, expected command output and local data. Never reuse numbers from an earlier message without re-checking them.
1. The exact commands, with what output to expect: `cd <main folder>/.claude/worktrees/<branch>` (the owner checks the branch in its worktree; `git switch` in the main folder would disturb other sessions), then `pnpm typecheck && pnpm lint && pnpm test` (current file/test counts; whether a "SKIPPED" notice is expected), plus the task's manual checks (e.g. "run `pnpm sync` against the dev sheet and confirm no duplicates on a second run"), saying what each should print given the current local data.
2. The best real-data check for the task (e.g. "leave a self↔partner Venmo transfer in the inbox, sync, and confirm both copies are on one suggestion"), where to look at the result, and what would count as wrong.
3. Point to where these commands live in the docs (e.g. LOCAL_DEV sections) so the owner can rerun them later; if a command used during the session isn't documented, add it.
4. Offer to go through them together: run the safe ones yourself when asked, read results with the owner using value-free checks (counts, codes, booleans), and explain anything surprising before suggesting a fix. A data reset or other destructive step needs the owner's explicit yes.

Then **STOP** until the owner is satisfied; remind them merging is theirs.

## After merge (when the owner says it's merged)
- Confirm with `gh pr view <n> --json state`. Then **offer** (and do it only with the owner's yes):
  1. Leave the session's worktree first: `ExitWorktree` with `keep`. `worktree:remove` refuses to run from inside a worktree, and the script does the removal itself.
  2. From the main folder, `git pull` on `main`, then `pnpm worktree:remove <branch>`. It removes the worktree, deletes the merged local branch and releases a dev-sheet lock it held. Add `--drop-tables` to delete that slot's tables too; ask separately, since it deletes data.
  3. Delete the remote branch if it still exists (the repo auto-deletes merged branches), then `git fetch --prune`.
- **Release**, when the PR's Release section says one is needed. Remind the owner that merging didn't deploy it, then walk through DEPLOY "Releasing":
  1. Wait for CI on `main` to pass (`gh run list --branch main --workflow CI`).
     - **If the PR changes `BudgetHelper-Deploy`** (the GitHub trust and the role's permissions): that stack is laptop-only, and the pipeline may fail until it's updated. So first show `pnpm cdk diff BudgetHelper-Deploy --profile budget-helper`, deploy it from the laptop only with the owner's OK, then continue.
  2. **Schema bump**: first `pnpm lambdas:stop && pnpm migrate --env .env.aws`. The deploy job's migration guard runs before `diff` too, so it refuses otherwise.
     - The app is down from here until step 5. Once migrated, keep the Lambdas stopped until the new code is deployed: never `lambdas:start` the old code to back out, because it writes items in the old shape that the recorded migration won't revisit (DEPLOY).
     - To read the diff before stopping, preview it from the laptop first: `pnpm build:web && pnpm cdk diff BudgetHelper-Data BudgetHelper-Cert BudgetHelper-App --profile budget-helper`.
  3. The owner runs Actions → Deploy → `main`, mode `diff`. They prefer to start Actions runs themselves.
     - Offer to check its log (`gh run view <id> --log`) against the PR's expected diff.
     - `WEB_DOMAIN` is private: redact it before showing output, and confirm it appears 0 times in the log.
     - Anything unexpected (IAM, tables, a replacement): stop and explain before any deploy.
  4. The owner runs mode `deploy`. Confirm the result from the log, and that the app and `/api/health` answer `200`.
  5. **Schema bump**: then `pnpm lambdas:start`.
  - Never start the Deploy workflow, or deploy from the laptop, without the owner's yes for that run. A PR that changes `BudgetHelper-Deploy` says so in its Release section (step 1).
- Suggest what's next (the next stage, or open follow-ups from this one), and whether a fresh session is better (usually yes, after a long one).
