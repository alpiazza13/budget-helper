import type { Linter } from 'eslint';

/** Per-package `no-restricted-imports` / `no-restricted-globals` configs enforcing the dependency rule. */
export function boundaryConfigs(): Linter.Config[];
