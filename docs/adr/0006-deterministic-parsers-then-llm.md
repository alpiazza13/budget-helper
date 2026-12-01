# ADR-0006: Deterministic parsers for facts; LLM (Amazon Bedrock) for judgment

- Status: accepted; the API choice (Converse + forced tool use) is superseded by [ADR-0019](0019-anthropic-bedrock-sdk-structured-outputs.md), and the provider (Bedrock) by [ADR-0027](0027-anthropic-api-direct.md): Claude through Anthropic's API
- Date: 2026-11-20

## Context
Bank and Venmo alerts are tightly templated. The most damaging possible error is a wrong amount. Emails contain sensitive data (card digits, names). The owner's descriptions and categories are personal and stylistic ("lunch from bofa"), which code can't produce.

## Decision
- Sender-specific code parsers extract amount, date, card last 4, merchant, counterparty and direction. The LLM never produces these for known senders.
- The LLM (Amazon Bedrock, Claude Haiku-class, Converse API with forced tool use, zod-validated) produces description, category, period, calcio fields and fallback extraction.
- The LLM receives parsed event JSON, not raw email. The only exception is the `unparsed` fallback, which is redacted first and whose amount must appear literally in the source text.
- No fine-tuning. Context = parsing rules + vocabulary + recent rows + exact-match memory from past approvals (lightweight retrieval, no vector DB).

## Alternatives considered
- **LLM for everything**: simpler to start, but risks made-up amounts and sends more sensitive data.
- **Anthropic API direct / OpenAI**: equally capable. Bedrock keeps auth (IAM), billing and data handling inside the AWS account. The model is swappable behind `SuggesterPort`.
- **Vector RAG**: unnecessary; lookups are exact on a normalized merchant or team.

## Consequences
New senders need a parser (or live with `needs_review` fallbacks). The AI cost is negligible. Quality improves as approvals accumulate in memory.
