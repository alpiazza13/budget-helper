# Spending safety for the AI

**In short:** I kept pressing on worst-case cost until every way spending could run away had a bound. The final design combined my threat model with a different mechanism from the one I first proposed.

## Context
In Stage 5b the app started calling a paid LLM to write row descriptions and draft rows from free-text emails. Each call costs a fraction of a cent. A bug or a flood of emails could multiply that without anyone noticing.

## Question 1: can a request retry forever?
> So this is the only place in the entire codebase where calls to the Anthropic API will be made, right? Are we absolutely sure that there is nothing that can cause a single request to be retried infinitely, either in this code or in any code that calls it?

Claude checked the code instead of answering from memory:
- There's one call site.
- Each call makes at most 2 requests, because the SDK's own retries are off and the code retries once.
- Nothing re-runs a call in a loop.

But the check also found the real gap: **nothing capped total spend across sync runs.** That led to a cap of 100 AI calls per run and 100 per day, enforced by an atomic counter in the database. A failed counter write retries the email instead of calling the AI uncounted.

## Question 2: the kill switch is slow
The backstop at the time was an AWS budget action that cuts off the AI when spend passes $5. I pointed out its weakness:

> Do you think this is sufficient even though we know that this kill switch can fire on a few hours of delay? ... Maybe if we have a maximum email processing limit per sync, that would also protect against a single sync running against 1 million emails that have been flooded into the inbox.

At first I doubted my own idea, since the daily AI cap already bounded the AI cost. Then I came back to it: an inbox flooded all day, with a sync every 15 minutes, still sounded bad.

Claude worked through the scenario and argued that a plain per-run limit would make a *continuous* flood worse:
- The sync cursor can't move past emails a run didn't process, so every run re-lists the growing backlog.
- With a large enough backlog, the repeated reads would cost more than having no limit at all (Claude's estimate for a million-message backlog was about $24 a day).
- My real card alerts would sit behind the flood, oldest first, for days.

## Result: a flood breaker
If one run finds more than 500 new messages, it processes **none** of them. It stops with a loud error, leaves the cursor where it was, and waits for me to act. The flood doesn't clear by itself, so the steps are: trash the flood in Gmail, add a filter for new ones, then run `pnpm sync --allow-flood` once. The same flag lets a legitimate large batch through. While a flood lasts, each run costs one listing and at most 501 database reads, with no AI calls, so the flood costs almost nothing.

When the AI later moved from Bedrock to Anthropic's API, the slow kill switch was replaced by hard limits in the Anthropic Console: a $10 prepaid balance with no auto-reload, and a monthly workspace cap ([ADR-0027](../adr/0027-anthropic-api-direct.md)).

## Why it matters
The good outcome came from the back-and-forth, not from either side alone. I named the failure modes: unbounded retries, a lagging backstop, a sustained flood. The mechanism I first proposed had a flaw, and the discussion produced a better one. The questions also exposed a gap neither of us had named before, which was the total spend across runs.

**Where it's recorded:** [DESIGN](../DESIGN.md) ("Spending guards", "Flood breaker"), [ADR-0027](../adr/0027-anthropic-api-direct.md); PRs [#10](https://github.com/alpiazza13/budget-helper/pull/10), [#28](https://github.com/alpiazza13/budget-helper/pull/28).
