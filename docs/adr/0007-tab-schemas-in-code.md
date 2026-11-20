# ADR-0007: Tab schemas live in code; the sheet is verified, not interpreted

- Status: accepted
- Date: 2026-11-20

## Context
Options: model each tab's columns in code, store them in the DB, or let the AI infer them by reading the sheet each time.

## Decision
A typed tab registry in `packages/domain` (headers, columns A–F, date format, zod row schema). Tab *titles* come from config. Before every write, row 1 A–F is compared with the registry; a mismatch fails the publish with `schema_mismatch`. The sheet is read only for verification, category vocabulary, recent-row examples, and reimbursement candidates.

## Alternatives considered
- **Schemas in the DB**: editable without a deploy, but a schema change needs code changes anyway (forms, validation, prompts).
- **AI reads the sheet each time**: wasteful, nondeterministic, and risky for writes.

## Consequences
A column change = a reviewed code change (+ redeploy). Drift is detected loudly instead of corrupting data.
