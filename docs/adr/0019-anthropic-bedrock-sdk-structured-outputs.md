# ADR-0019: Claude on Bedrock through Anthropic's Bedrock SDK, with structured outputs

- Status: superseded by [ADR-0027](0027-anthropic-api-direct.md) (Bedrock access was refused; structured outputs, effort and the one retry carry over)
- Date: 2026-11-23

## Context
ADR-0006 chose Amazon Bedrock with the **Converse API and forced tool use** for structured answers. When Stage 5b was built, the current Claude models had thinking on by default, and several of them refuse a forced tool choice (`tool_choice: tool`/`any` returns a 400). Whether Claude Haiku 5.5 accepts it with thinking on wasn't documented. Anthropic's recommended way to call Claude on Bedrock is its Bedrock SDK (the "Mantle" client, which speaks the Claude Messages API inside the AWS account), with **structured outputs** (`output_config.format`, a JSON schema the answer must match).

## Decision
- The suggester uses `@anthropic-ai/bedrock-sdk` (`AnthropicBedrockMantle`) with `@anthropic-ai/sdk` types, signed with the AWS profile (`AWS_PROFILE`; the Lambda role in Stage 9). There is no Anthropic API key. Billing, IAM and data handling stay in the AWS account, as ADR-0006 wanted.
- Answers are shaped by structured outputs (hand-written JSON schemas, every property required, "absent" = `null`), then validated with the contracts' zod schemas as before.
- Model: Claude Haiku 5.5 (`us.anthropic.claude-haiku-5-5`, the US-only inference profile, so email text is processed in US regions), effort `low`, configurable with `BEDROCK_MODEL_ID` (owner decision, Stage 5b).
- One retry per call (the SDK's own retries are off), then a value-free `BedrockSuggesterError`.
- The rest of ADR-0006 stands: parsers decide facts, and the AI decides judgment fields and the fallback (whose amount is a quote checked by code).

## Alternatives considered
- **Converse + forced tool use** (ADR-0006 as written): one AWS SDK, works with non-Anthropic Bedrock models too. But forced tool choice is refused by several current Claude models, and Converse lags the Messages API in features.
- **Anthropic API directly**: same model and code, no AWS model-access request. But it needs a long-lived API key (a new secret), and the data leaves the AWS account. Kept as the fallback if Bedrock access is refused (owner discussion, Stage 5b).
- **A non-Anthropic Bedrock model (Amazon Nova) via Converse**: no Anthropic use-case form. But it is probably weaker at following the owner's rules and style; not chosen (owner decision).

## Consequences
- Two new dependencies (`@anthropic-ai/sdk`, `@anthropic-ai/bedrock-sdk`), pinned to releases at least two weeks old, plus two transitive overrides (`pnpm-workspace.yaml`).
- Only Claude models work through this client. Switching to another Bedrock provider means a second adapter behind `SuggesterPort`.
- Whether the Mantle endpoint takes the inference-profile ID (`us.anthropic.…`) or the bare model ID (`anthropic.claude-haiku-5-5`) is checked on the first real call (SETUP §4). It is only a `.env` change either way.
- New AWS accounts may have to request Anthropic model access through AWS Support (SETUP §4).
