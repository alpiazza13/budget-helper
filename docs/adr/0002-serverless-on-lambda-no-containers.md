# ADR-0002: Serverless on Lambda + API Gateway; no containers in production

- Status: accepted
- Date: 2026-11-20

## Context
Requirement N1: near-zero monthly cost. Traffic is tiny (one or two users, a sync every 15 minutes). Containers were considered for portability and reproducibility.

## Decision
- Run the API and sync worker as Node Lambda functions, bundled as zips by CDK `NodejsFunction` (esbuild).
- Expose the API through **API Gateway HTTP API**, behind CloudFront on the same domain as the SPA (`/api/*`).
- Keep the Hono app independent of Lambda (a thin handler wrapper), so a Dockerfile can be added later in about 15 lines if hosting changes.
- Use the modular `@googleapis/gmail` and `@googleapis/sheets` packages (not the monolithic `googleapis`) to keep bundles small.

## Alternatives considered
- **ECS/Fargate or App Runner with containers**: always-on compute costs real money every month; breaks N1.
- **Lambda container images (ECR)**: useful only for large bundles or native dependencies; adds a registry and build step for no gain.
- **Lambda Function URL instead of API Gateway**: free, but no throttling or access logs and less standard. API Gateway HTTP API costs about $1 per million requests, i.e. cents here.

## Consequences
- 30 s API Gateway integration timeout → long work (sync) runs asynchronously.
- Cold starts of a few hundred ms on the first request; acceptable.
- Reproducibility comes from pinned Node (`.nvmrc`), the lockfile and CI rather than images.
