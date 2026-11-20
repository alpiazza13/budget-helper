# ADR-0009: Private values live only in env/SSM; enforced by gitleaks

- Status: accepted
- Date: 2026-11-20

## Context
Requirements: the partner's name must never appear in code or docs; card/account identifiers used for routing must never be in git. The real partner tab title contains her name, and email content and sheet data contain it too.

## Decision
- Code and docs say only "partner"; tab key `partner_spending`.
- Private values (partner names, partner tab title, `CARD_ROUTES`, self names/emails, inbox address, spreadsheet IDs) come from `.env` locally and SSM in AWS, validated by the config module.
- `pnpm secrets:gitleaks` generates a gitignored private gitleaks config from `.env`. A lefthook pre-commit hook runs gitleaks with the default and private rules; CI runs the same using the `PRIVATE_TERMS` repo secret.
- Fixtures are synthetic or scrubbed (`pnpm fixtures:scrub`) and reviewed by eye.
- Parsing rules (which will mention cards and the partner) are stored in the DB, not git.
- Logs redact partner identifiers and content.

## Consequences
Private data still exists in the DB, blob store and LLM prompts. That's acceptable: it's data, protected by access control and encryption, not source. A clean clone of the repo reveals nothing personal.
