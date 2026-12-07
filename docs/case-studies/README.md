# Case studies

These are moments from building this app where I changed the outcome: decisions I pushed back on, gaps I found, and trade-offs I made.

I built the app with Claude Code as the implementing agent, working stage by stage from the design docs in this folder's parent. I set the requirements, approved each plan, walked through the commits of each PR and verified each change by hand before merging. These notes cover the moments where that review changed what got built.

Each case study links to the ADRs and PRs where the result is recorded. Quotes are from my messages during the work, with spelling fixed. Claude drafted these notes from the session transcripts, and I reviewed them.

| Case study | In one line |
|---|---|
| [Every email reaches me](every-email-reaches-the-owner.md) | The app may suggest, but it never decides on its own that an email doesn't matter. |
| [Label if and only if it would trash](label-iff-trash.md) | A reversible mode for handling finished emails, built so that switching modes later can't change *which* emails are acted on. |
| [Spending safety for the AI](spending-safety.md) | From "can a request retry forever?" to per-run and per-day limits and a flood breaker. |
| [The Gmail link and browser account order](gmail-link-account-order.md) | A link that only worked by luck, caught by testing it by hand before merging. |
| [Questioning a quota request](lambda-quota.md) | Two questions that showed an AWS quota request wasn't needed at all. |

## Smaller examples
- **Signing out with unsaved changes should warn.** The editor warned before discarding edits when you clicked another card, but not on Sign out, because Claude counted Sign out as a deliberate click. I argued that losing the edits is the same loss either way, so it should ask the same way. It now asks (Stage 7a, PR [#16](https://github.com/alpiazza13/budget-helper/pull/16)).
- **A wrong command in the docs.** The local instructions for running against the real sheet said `pnpm dev --env .env.prod-local`. When I followed them it failed, and I found that the two halves had to be run separately (`pnpm dev:api --env …` and `pnpm dev:web`). The cause: pnpm passes the flag to Vite too, and Vite rejects it. The docs were fixed (PR [#21](https://github.com/alpiazza13/budget-helper/pull/21)).
- **Checking what the tests actually cover.** We hadn't seen an unreadable email show up in the app by hand, so I asked whether the automated tests were enough to trust that path. Mapping each step to its tests showed one gap, and a test was added (PR [#21](https://github.com/alpiazza13/budget-helper/pull/21)).
- **Questioning a rule as it was described.** Claude described the rule as "the AI never produces amounts or dates". I asked why a note to myself like "Whole Foods, $15, groceries" shouldn't get an AI-drafted amount and date. It turned out the rule only covers known senders, whose amounts come from parsers. Free-text notes do get a full AI draft. If the drafted amount doesn't appear in the email text, the suggestion is flagged for review. The description was wrong, not the design (Stage 5a, [ADR-0018](../adr/0018-store-every-inbox-email.md)).
- **Pushing back on a privacy rule, and accepting the answer.** I asked why descriptions couldn't appear in logs that only I can read, if the rule meant giving up Google's official client libraries. We kept both: the official libraries, wrapped so that their errors carry only status codes. The wrapper also keeps out the private values Google's raw errors can quote, such as tab titles and the row being written. While working through it, we found that raw errors can include request bodies too, and with them credentials such as the token refresh request, which is a stronger reason than privacy to keep them out of logs (Stage 4, [ADR-0016](../adr/0016-google-clients-and-raw-mime.md)).
- **The cut-over start point.** Before switching to the real sheet, I asked whether unread mail already in the inbox would turn into suggestions. That led us to pick `sync:init --since` over `--from-now`, because the only mail still in the inbox was mail I hadn't entered yet. I also chose manual syncs from the app over a background schedule for that stage (Stage 8, PR [#36](https://github.com/alpiazza13/budget-helper/pull/36)).
