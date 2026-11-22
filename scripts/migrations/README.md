# Data migrations

`pnpm migrate` runs every `NNNN-kebab-name.ts` here that isn't recorded as `migration#NNNN-kebab-name` in the Meta table, in number order ([ADR-0015](../../docs/adr/0015-schema-versions-and-migrations.md)).

```ts
// 0001-example.ts
import type { Migration } from '../lib/migrations.js';

export default {
  description: 'one line saying what changes',
  async up({ ctx, repos, log }) {
    // Scan the affected table with ctx.doc / ctx.tables, rewrite each item to the new shape with the new
    // schemaVersion, and log counts (never item contents).
  },
} satisfies Migration;
```

Rules:

- **Idempotent**: a crash after `up()` but before the record is written re-runs it.
- Bump the repository's `*_SCHEMA_VERSION` in the same change that adds the migration; repos refuse items with any other version.
- Never renumber or edit a migration that has run anywhere. Fix forward with a new one.
- Run `pnpm migrate --dry-run` first; on AWS, run it before deploying code that reads the new shape (DEPLOY).
