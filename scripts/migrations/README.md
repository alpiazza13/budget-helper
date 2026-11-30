# Data migrations

`pnpm migrate` runs every `NNNN-kebab-name.ts` here that isn't recorded as `migration#NNNN-kebab-name` in the Meta table, in number order ([ADR-0015](../../docs/adr/0015-schema-versions-and-migrations.md)).

```ts
// 0001-example.ts
import type { Migration } from '../lib/migrations.js';

export default {
  description: 'one line saying what changes',
  async up({ ctx, repos, log, renewLock }) {
    // Scan the affected table with ctx.doc / ctx.tables, rewrite each item to the new shape with the new
    // schemaVersion, and log counts (never item contents). Call renewLock() every few minutes if this can run
    // longer than 15 minutes.
  },
} satisfies Migration;
```

Rules:

- **Idempotent**: a crash after `up()` but before the record is written re-runs it.
- Bump the repository's `*_SCHEMA_VERSION` in the same change that adds the migration; repos refuse items with any other version. Never change `APPLIED_MIGRATION_SCHEMA_VERSION`: the runner must always be able to read its own records.
  - The one exception is a pure cache whose every reader treats an unreadable item as a miss and overwrites it: `VOCAB_SCHEMA_VERSION` (Meta `vocab#<tab>`) went from 1 to 2 with no migration (item 2 before Stage 8, `packages/app-services/src/tab-lists.ts`). Anything else gets a migration. While old and new code run side by side (a deploy), each rewrites the other's cache item: harmless churn.
  - The other exception is a migration that only backfills a **storage-only attribute derived by the repository** (so the record's stored shape doesn't change): `0002-email-waiting` re-puts waiting emails through `repo.update` so `to()` adds `waiting` for the sparse `byWaiting` index, and `EMAILS_SCHEMA_VERSION` stays 2 ([ADR-0024](../../docs/adr/0024-waiting-index-and-unreadable-emails.md)). The repo code that derives and strips the attribute must ship with or before the migration (an attribute the repo doesn't strip fails the strict read).
- Never renumber or edit a migration that has run anywhere. Fix forward with a new one.
- Run `pnpm migrate --dry-run` first; on AWS, run it before deploying code that reads the new shape (DEPLOY).
- **Stop every writer while migrating, and keep them stopped until the new code runs** (`pnpm dev`, `sync:watch`; on AWS the schedule and the API). Old code writes items in the old shape: during the migration, and afterwards too, where the recorded migration never revisits them.
- **A rewrite is conditional on what was scanned**: the old schema version *and* the item's optimistic-concurrency `version` (where the record has one), so a concurrent write is never overwritten with the stale scanned copy. The put then fails and the migration stops; re-running rescans. See `0001-email-resolved.ts` (SourceEmails v1 → v2: `trashedAt` → `resolved {at, action}`, item 6 before Stage 8, [ADR-0023](../../docs/adr/0023-resolve-action.md)), whose test also covers paging and a racing write.
