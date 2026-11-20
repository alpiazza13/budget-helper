# ADR-0004: API contracts with Zod + OpenAPI (Hono `@hono/zod-openapi`)

- Status: accepted
- Date: 2026-11-20

## Context
Frontend and backend should share types end to end. The two main candidates were tRPC and contract-first Zod + OpenAPI. The skill's value outside TypeScript-only shops was also a consideration.

## Decision
- Backend framework: **Hono**.
- Routes are defined with `@hono/zod-openapi`; zod schemas validate requests and responses at runtime.
- `pnpm gen:openapi` emits `openapi.json`; `openapi-typescript` generates client types; the SPA calls the API with `openapi-fetch`.
- CI fails if the generated spec or types are stale.

## Alternatives considered
- **tRPC**: excellent DX and less boilerplate, but TypeScript-only, not plain REST, and no language-neutral spec.
- **Express/Fastify + hand-written OpenAPI**: spec and code drift apart.

## Consequences
- Real REST endpoints, browsable with Swagger UI, callable from any language or tool.
- A generation step in the build; slightly more boilerplate per route than tRPC.
