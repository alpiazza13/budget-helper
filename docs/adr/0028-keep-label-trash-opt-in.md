# ADR-0028: Keep `label` on the real sheet; `trash` is opt-in

- Status: accepted
- Date: 2026-12-02

## Context
ADR-0023 added `GMAIL_RESOLVE_ACTION = none | label | trash` so the owner could dogfood with a reversible action, then switch to `trash`. The plan (IMPLEMENTATION_PLAN Stage 8) had two steps: about a week against the dev sheet with `label`, then the real sheet with `label` "until you trust it", then `trash`, which AWS (Stage 9) would use too.

After the fixes before Stage 8, the owner is confident enough to go straight to the real sheet, and sees no reason to trash finished emails. By ADR-0023's design the two modes differ only in Gmail: only the Gmail adapter reads the setting, every caller decides *whether* an email is done the same way in every mode, and an email resolved once is never acted on again. So `trash` would remove an email from the inbox and, 30 days later, from Gmail for good, while the app's own behavior stays the same.

## Decision
- **Stage 8 skips the dev-sheet week** (owner decision, 2026-12-02). The cut-over goes straight to the real sheet. The checks the week was for move to the first days on the real sheet: the `processed` label and read state on the first approve, and calcio on real traffic.
- **`label` is the chosen setting** for the real sheet locally (`.env.prod-local`) and on AWS (Stage 9).
- **`trash` stays supported and is opt-in**: the owner may switch to it any time by changing the setting; nothing plans or requires the switch. ADR-0023's rules (trash iff label, resolved once, emails labeled before a switch stay labeled) apply unchanged.
- **Separate local tables for the real sheet** (owner decision, from review): `.env.prod-local` uses `TABLE_PREFIX=bh-local-prod-`, created fresh. The `bh-dev-*` tables hold pending suggestions synced from the real inbox during testing (mostly purchases already typed in by hand), merchant memory from test approvals, a cursor and the dev sheet's cached dropdown lists; the sheet is chosen by config at approve time, so any of those approved under `.env.prod-local` would land on the real sheet. `bh-prod-` is left to AWS (DEPLOY). The new tables start with no parsing rules (set them from `my-rules.md`), no merchant or calcio venue memory, and their own daily AI count.
- **The dev `.env` goes to `GMAIL_RESOLVE_ACTION=none` at the cut-over** (owner decision, from review). Dev runs read the same real inbox; under `label`, a dev approve would mark a real email `processed` for a row on the dev sheet, and it would never be suggested for the real one. So `label:processed` keeps meaning "done on the real sheet".
- No code changes: the code already supports all three values and `--env` on every command used.

## Alternatives considered
- **Keep the dev-sheet week**: the fixes before Stage 8 were each verified against the dev sheet, and the app writes only columns A–F after a header check, so a wrong row on the real sheet is a row to correct by hand. The owner judged the week not worth the delay.
- **Plan the switch to `trash` (ADR-0023's path)**: it gains a cleaner inbox but loses Gmail's copy after 30 days, and finished mail is already read and labeled, so `-label:processed` or `is:unread` shows only what's waiting.
- **Remove `trash` from the code**: the owner may want it later, and it is already built and tested.
- **Reuse the `bh-dev-*` tables after clearing them**: there is no selective clear (`db:reset` drops users too, and rejecting or dismissing in the app resolves real emails), and the two setups would keep sharing a cursor and data afterwards.

## Consequences
- The budget inbox keeps every finished email, read and labeled `processed`. Card and Venmo alerts are small, so storage is not a concern for years.
- **Open in Gmail** keeps working for every finished email, not only for 30 days.
- Stage 8's optional `memory:backfill` is unchanged by this decision: it reads alerts entered by hand before the app (in Trash, or left in the inbox before the cut-over), not `label:processed`, whose memory was learned at publish.
- Stage 9 configures AWS with `label`. CLAUDE.md rule 3's exception for `.env.prod-local` now reads "real sheet, `label`; `trash` only if the owner turns it on".
- If the owner turns `trash` on later, the RUNBOOK row "Switching `GMAIL_RESOLVE_ACTION` from `label` to `trash`" still applies: emails labeled before stay labeled.
