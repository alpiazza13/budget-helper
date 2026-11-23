import { defineConfig } from 'vitest/config';

// `pnpm test:live`: tests against real Google APIs (the dev spreadsheet, the budget inbox read-only). They refuse to
// run unless LIVE_TESTS=1 (packages/adapters/src/google/live-env.ts) and are never part of `pnpm test` or CI.
// One file at a time and generous timeouts: real network calls, shared quota.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.live.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
