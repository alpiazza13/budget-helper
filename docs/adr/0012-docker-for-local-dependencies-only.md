# ADR-0012: Docker only for local dependencies

- Status: accepted
- Date: 2026-11-20

## Context
Should the app itself run in containers during development?

## Decision
Docker Compose runs DynamoDB Local (and optionally dynamodb-admin). The api and web apps run natively (`pnpm dev`) for fast hot reload and simple debugging. Production uses no containers (ADR-0002).

## Consequences
Contributors need Node + pnpm installed at the pinned version. If hosting ever moves to containers, add a Dockerfile for `apps/api`; the app is already platform-independent.
