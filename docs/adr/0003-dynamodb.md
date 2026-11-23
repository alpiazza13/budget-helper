# ADR-0003: DynamoDB for application state

- Status: accepted
- Date: 2026-11-20

## Context
The app stores suggestions, source email metadata, audit logs, memory, rules, users and sync state. The Google Sheet remains the system of record for budget rows. Suggestion payloads vary by tab.

## Decision
DynamoDB (on-demand), a handful of plain tables (not single-table design), zod validation on every read/write, and a `schemaVersion` on every item. Varying payloads are stored as validated nested attributes.

## Alternatives considered
- **Postgres (RDS/Aurora)**: JSONB would handle varying payloads fine, so flexibility isn't the deciding factor. Cost is: managed Postgres on AWS isn't near-zero.
- **Hosted free-tier Postgres (Neon/Supabase)**: viable, but adds a second cloud vendor and pausing behavior; reconsider if relational queries become important.
- **SQLite on Lambda/EFS**: awkward with concurrent Lambdas.

## Consequences
- Access patterns must be designed up front (they are few: by id, by status, by message, by dedupe key).
- No ad-hoc SQL; analytics stay in the spreadsheet.
- Schema evolution is handled in code (strict `schemaVersion` reads plus `scripts/migrations/`, [ADR-0015](0015-schema-versions-and-migrations.md)), plus CDK for tables and indexes.
