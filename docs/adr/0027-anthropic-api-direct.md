# ADR-0027: Claude through Anthropic's API, not Bedrock

- Status: accepted (supersedes [ADR-0019](0019-anthropic-bedrock-sdk-structured-outputs.md); the provider part of [ADR-0006](0006-deterministic-parsers-then-llm.md))
- Date: 2026-12-01

## Context
Stage 5b built the AI suggester on Amazon Bedrock (ADR-0019) so that billing, IAM and data handling stayed in the AWS account. The account's request for Anthropic model access on Bedrock was refused, and an AWS Support case didn't change that. So the AI couldn't be verified, and the app ran with `SUGGESTER=off` (placeholders). ADR-0019 had kept "the Anthropic API directly" as the fallback if Bedrock access was refused.

The suggester already spoke Anthropic's Messages API (Bedrock's Mantle endpoint is the same API). Only the client and how it authenticates differ.

## Decision
- The suggester (`ClaudeSuggester`, `packages/adapters/src/claude/`) calls Anthropic's API with `@anthropic-ai/sdk`'s own client, authenticated with an API key (`ANTHROPIC_API_KEY`) passed explicitly, so the SDK never falls back to another credential on the machine. `SUGGESTER=anthropic` turns it on; `off` and `fake` are unchanged.
- Bedrock is **removed**, not kept as a second option (owner decision D1): one provider, no code path nobody can run. `SUGGESTER=bedrock` is refused; leftover `BEDROCK_*` lines are reported as unknown and ignored. `@anthropic-ai/bedrock-sdk` is dropped.
- Model Claude Haiku 5.5 (`ANTHROPIC_MODEL_ID=claude-haiku-5-5`), effort `low`, structured outputs, one retry, zod validation: all as in ADR-0019.
- **US-only processing** (owner decision D4): every request sets `inference_geo: 'us'` (billed at 1.1×), as the `us.` inference profile did on Bedrock. `ai.call` log lines record where each request ran, as the API reports it (`usage.inference_geo`; `us` on every call of the first real-inbox run).
- **The key is a secret** like the Gmail refresh token: `.env` locally (gitignored; a private gitleaks rule is generated for it), an SSM SecureString on AWS (Stage 9a). The key belongs to a dedicated Console workspace (`budget-helper`), one key per environment.
- **Spending cap**: prepaid credit with auto-reload off ($10, owner decision D3) is the hard cap, plus the workspace's $5/month spend limit. Both replace the AWS budget action and the Bedrock-only role it could deny, which the owner deleted (SETUP §4 step 4). The code's limits (100 AI calls per sync run, 100 per New York day; DESIGN §12) are unchanged (D2).

## Alternatives considered
- **Keep Bedrock alongside** (`SUGGESTER=anthropic|bedrock`): handy if AWS ever grants access, but the Bedrock path could never be tested, and every later change would have to keep it working. Restoring it is about a day's work from git history (owner decision D1).
- **A non-Anthropic Bedrock model (Amazon Nova)**: no Anthropic access needed, but rejected in Stage 5b as weaker at following the owner's rules and style.
- **Workload identity federation instead of an API key**: no long-lived key, but it needs a cloud identity, which a laptop doesn't have (the key is needed locally anyway). Worth weighing for the sync Lambda in Stage 9a.
- **Global processing** (the API's default): 10% cheaper, but the owner prefers US-only, consistent with the Bedrock choice (D4).

## Consequences
- **Data leaves the AWS account**: Anthropic receives the prompts (parsed facts, or redacted email text for the fallback). Its commercial terms say it may not train on customer content, and API inputs and outputs are deleted within 30 days (with exceptions); the exact wording and the date it was checked are in SETUP §4b. Redaction and "facts only for known senders" are unchanged (DESIGN §12).
- **A new long-lived secret** (the API key), with an expiry set in the Console (one year locally). An expired or revoked key makes every AI call fail with `http_401`, and used-up credit or the spend limit probably with `http_400` (unconfirmed until seen): sync carries on with placeholders, as for any AI failure (RUNBOOK).
- **Cheaper**: at Haiku 5.5's API price ($0.10 / $0.50 per million input / output tokens, ×1.1 for US-only), a call is about $0.0012, so a day at the limit costs about $0.25 (DESIGN §12).
- **Stage 9 gets simpler**: no Bedrock role for the sync Lambda to assume and no kill switch. The Lambda needs outbound internet (it has it: no VPC) and the key from SSM.
- Log event names changed from `bedrock.call` / `bedrock.retry` to `ai.call` / `ai.retry` (plus a new `ai.failed` with the final code), and the error class from `BedrockSuggesterError` to `ClaudeSuggesterError`.
