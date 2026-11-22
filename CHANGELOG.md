# Changelog

## Unreleased
- `/implement` Claude Code skill: one workflow for stages, features and bug fixes (prerequisite check, plan approval or failing-test reproduction, reviewer agent, PR, verification steps, commit walkthrough). CLAUDE.md branch naming now covers `feature-<n>-…` and `fix-<short-name>`.
- Stage 1 done: contracts (`LocalDate`, `Cents`, `TabKey`, strict write rows + lenient sheet rows, `Operation`, `OpStatus`, `Warning`, `Suggestion`, `ApiError`); domain money utils, New York date utils (`@date-fns/tz`) with `M/D/YYYY` / `M/D/YY` tab formats, tab registry with `rowToSheetValues` / `sheetValuesToRow` / `headersMatch`, `normalizeMerchant`. Domain tests run under two far-from-New-York host time zones (one with DST) to catch host-time-zone bugs. Config card routes now use `SpendingTabKey` from contracts.
- Stage 0 done: pnpm workspace scaffold (Node 24, pnpm 12, TypeScript 6 strict + project references), ESLint with dependency boundaries, Prettier, Vitest projects, zod config schema + `pnpm config:check`, private gitleaks rules (`pnpm secrets:gitleaks`), lefthook pre-commit/commit-msg hooks, GitHub Actions CI, DynamoDB Local compose, ADR-0013.
- docs: initial design, architecture, implementation plan, setup/dev/deploy/runbook/parser docs, ADRs 0001–0012.
