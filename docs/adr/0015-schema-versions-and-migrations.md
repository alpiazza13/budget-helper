# ADR-0015: Strict schema versions, upgraded by migrations

- Status: accepted
- Date: 2026-11-22

## Context
Every DynamoDB item carries a `schemaVersion` and is validated with zod on read and write (ADR-0003). Record shapes will change. A later stage might add a required field to `Suggestion`, for example. Items already in the table then have the old shape. Something has to bring old items and new code together. The tables are small (hundreds to a few thousand items), and there is one writer environment per table set (local dev, or prod).

## Decision
- **Strict reads.** Each repository has one current `*_SCHEMA_VERSION` and refuses any item with another version (`SchemaVersionError: … expected 2; run pnpm migrate`). Each record shape has exactly one code path.
- **Migrations rewrite data.** `scripts/migrations/NNNN-kebab-name.ts` (default export `{ description, up(context) }`) rewrites affected items to the new shape and version. `pnpm migrate` runs, in number order, the files not yet recorded as `migration#<id>` in Meta. It records each one right after it succeeds and stops at the first failure. It holds `lock#migrate` (renewed before each migration), so two runs can't overlap.
- **Migrations are idempotent** (a crash between `up()` and the record re-runs it) and are never edited or renumbered once they have run anywhere.
- **Versions are per record kind**, including within the Meta table (sync cursor, vocab cache, applied migration and lease each have their own constant). **The applied-migration record (`migration#<id>`: `id`, `appliedAt`) is frozen at version 1**: the runner has to read it before any migration runs, so a migration could never upgrade it.
- Bumping a `*_SCHEMA_VERSION` and adding its migration happen in the same change. The one exception is a pure cache whose every reader treats an unreadable item as a miss and overwrites it: `VOCAB_SCHEMA_VERSION` (Meta `vocab#<tab>`) went to 2 with no migration (item 2 before Stage 8; `scripts/migrations/README.md`). While old and new code run side by side, each rewrites the other's item: harmless churn. On AWS, the migration runs before the code that reads the new shape is deployed (DEPLOY). Old code then can't read migrated items, so a deploy that bumps a version accepts a short window where the old Lambda fails on migrated items.

## Alternatives considered
- **Upgrade on read** (each repo keeps v1→v2→… converters and applies them while reading): no migration step, but the converters build up forever, old and new shapes stay mixed in the table, and every query has to handle all of them.
- **Lenient reads** (accept unknown versions, `passthrough`): silently hides shape bugs and defeats the zod-at-every-boundary rule.

## Consequences
- A missed migration fails loudly on first read instead of producing wrong data.
- Schema changes cost a small script each. That's acceptable at this table size: a full rewrite takes seconds.
- Additive *optional* fields don't need a version bump: old items still validate under the new code. The reverse doesn't hold: record schemas are strict (unknown attributes are refused), so **older code can't read items written with the new field**. That matters during a deploy window and after a rollback. Rolling back past an additive field means first removing that field from the items written meanwhile (a small script), or accepting read errors on those items until you roll forward again.
- `pnpm migrate --dry-run` shows what's pending, and RUNBOOK covers a stuck `lock#migrate` (`pnpm meta:unlock migrate`).
