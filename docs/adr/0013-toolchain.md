# ADR-0013: Toolchain: Node 24, pnpm 12, TypeScript 6, lefthook, pinned gitleaks

- Status: accepted
- Date: 2026-11-20

## Context
Stage 0 fixes the toolchain every later stage builds on. Constraints: the production runtime is AWS Lambda (ADR-0002); private values must be blocked before they reach git (ADR-0009); the dependency rule (ARCHITECTURE §2) must be enforced by tooling, not review.

## Decision
- **Node 24 LTS**, pinned in `.nvmrc` and `engines` (`>=24 <25`, `engineStrict`), matching the Lambda `nodejs24.x` runtime. Developers use a version manager that reads `.nvmrc` (fnm recommended).
- **pnpm 12** pinned via `packageManager` and provided by corepack (no global install). Shared versions live in the `catalog:` of `pnpm-workspace.yaml`. Install scripts are opt-in (`allowBuilds`): only esbuild is allowed.
- **TypeScript 6.0**, not 7.x: typescript-eslint (type-aware lint) supports `<6.1` only. Revisit when it supports TS 7.
- **Dependency boundaries** via per-package ESLint `no-restricted-imports` / `no-restricted-globals` (`eslint.boundaries.js`), with no extra plugin, plus each package's `rootDir: "src"`, which makes cross-package relative imports a type error. `contracts`, `domain` and `app-services` additionally ban Node built-ins, I/O clients, I/O globals (also via `globalThis.*`) and dynamic `import()`.
- **lefthook** as a devDependency (no global binary), hooks installed explicitly with `pnpm hooks:install`. Pre-commit runs gitleaks on staged changes, then lint-staged; commit-msg runs gitleaks on the message.
- **gitleaks** installed via Homebrew locally; in CI a pinned release binary verified by SHA-256, rather than `gitleaks-action` (third-party code with access to the repo token; license key required for org repos). GitHub Actions are pinned by commit SHA.
- `.env` parsing uses Node's built-in `util.parseEnv` (no dotenv dependency), into a plain object rather than `process.env`.

## Alternatives considered
- **nvm / Volta**: nvm works with `.nvmrc` too but slows shell startup; Volta pins in package.json but is a less common choice. Any `.nvmrc`-aware manager is fine.
- **husky**: needs a `prepare` install script; lefthook runs multiple jobs with one config and ships platform binaries.
- **eslint-plugin-boundaries / import-x**: more expressive, but an extra plugin for a rule set that fits in `no-restricted-imports`.
- **TypeScript 7 (native)**: faster, but would lose type-aware lint for now.

## Consequences
- Upgrading Node means bumping `.nvmrc`, `engines`, `@types/node` and the Lambda runtime together.
- A clean clone needs `corepack enable`, `pnpm install`, `pnpm hooks:install`, and gitleaks on PATH; the hook refuses to run without gitleaks.
- The CI gitleaks checksum must be updated with the version.
