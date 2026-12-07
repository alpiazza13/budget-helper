# Questioning a quota request

**In short:** two "why?" questions about an AWS quota request showed that the request, and the design behind it, weren't needed.

## Context
For the AWS deployment (Stage 9a), the plan reserved Lambda concurrency: 1 copy for the sync function, so two syncs can't run at once, and 5 for the API. AWS requires 10 concurrent slots to stay unreserved, and my new account's limit was only 10. So the plan was to request a quota increase to 1000, AWS's usual default.

## The questions
First:

> Why not request 20 instead of 1000?

Claude agreed that 20 was enough (1 + 5 reserved, plus 10 unreserved, needs 16), and was a slightly tighter safeguard as well. But AWS rejected the request: the self-service form only accepts values *above* the 1000 default. So I asked:

> Are you sure this is something we need to request?

## What we found
No. The reservations were a second guard on top of things that already held:
- **Two syncs at once** were already prevented by the sync lock in the database. A second copy exits as `locked` within a second, without touching the AI or the sheet.
- **Runaway cost** was already bounded. The account limit of 10 copies is a small cap in itself, and the API's throttling, the AI call limits and the Anthropic spending cap bound the cost whatever the concurrency. Beyond the sync lock, the reservations added little.

We dropped the reservations and the request. I also asked whether the limit of 10 would rise on its own without telling me. It can, and nothing in the app depends on its value.

## Why it matters
The first question was about the size of the request. The second questioned whether it was needed at all, and that one removed a support ticket with no fixed timeline from the deployment path. It also removed a piece of config that would have made every future deploy depend on a quota.

**Where it's recorded:** [ADR-0029](../adr/0029-aws-shape.md) ("No reserved concurrency"); PR [#38](https://github.com/alpiazza13/budget-helper/pull/38).
