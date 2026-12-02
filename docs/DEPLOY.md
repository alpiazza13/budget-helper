# Deploying to AWS

> Filled in during Stage 9. Outline and decisions below; replace TODOs with exact commands as they're validated.

## Shape
- CDK app in `infra/` with stacks: `Data`, `Api`, `Worker`, `Web`, `Ops` (see IMPLEMENTATION_PLAN Stage 9).
- Region: `us-east-1` (also needed for the CloudFront ACM certificate).
- **No VPC** for any Lambda (avoids NAT gateway cost).
- One environment (`prod`) to begin with; `TABLE_PREFIX=bh-prod-`.

## Secrets and private config (SSM Parameter Store, SecureString, AWS-managed key)
| Parameter | Content |
|---|---|
| `/budget-helper/prod/gmail-refresh-token` | Gmail refresh token |
| `/budget-helper/prod/gmail-oauth-client` | JSON `{id, secret}` |
| `/budget-helper/prod/login-oauth-client` | JSON `{id, secret}` |
| `/budget-helper/prod/session-jwt-secret` | random 48 bytes, base64 |
| `/budget-helper/prod/sheets-sa-key` | service account JSON |
| `/budget-helper/prod/private-config` | JSON: spreadsheet ID, partner tab title, `CARD_ROUTES`, `SELF_*`, `PARTNER_NAMES`, `PARTNER_REVIEW_LABEL` (optional), `PARTNER_TAB_LABEL` (optional), `GMAIL_ACCOUNT` |

Create them with `scripts/ssm-put.ts` (reads from a local file you then delete). TODO: exact command.

## First deploy
1. `pnpm -C infra cdk bootstrap` (once per account/region).
2. Put SSM parameters.
3. `pnpm -C infra cdk deploy --all`.
4. `pnpm migrate --env .env.prod-local`, then `pnpm users:add you@example.com --perms read,write,admin --env .env.prod-local`. `.env.prod-local` is gitignored. For these data commands it needs `AWS_REGION`, `AWS_PROFILE`, the prod `TABLE_PREFIX`, `BLOB_STORE=s3` + `BLOB_S3_BUCKET`, and **no** `DYNAMODB_ENDPOINT`. Each command prints the table prefix and endpoint before acting.
5. `pnpm sync:init --from-now --env .env.prod-local` (or copy the local cursor if cutting over from local).
6. Google Cloud: add `https://budget.<your-domain>/api/auth/google/callback` to the web OAuth client.

**Every later deploy that bumps a `*_SCHEMA_VERSION`**: stop the writers (disable the sync schedule; the API Lambda can be left with no traffic, or its concurrency set to 0), run `pnpm migrate --env .env.prod-local`, then deploy, then re-enable them ([ADR-0015](adr/0015-schema-versions-and-migrations.md)). Old code still running after the migration can write items in the old shape that the recorded migration won't revisit, and a write during the migration makes it stop (re-run it; RUNBOOK). A bump of the `vocab#` cache's version needs no migration (`migrate` is then a harmless no-op): its items are re-read from the sheet.

## Custom domain (Porkbun)
1. CDK requests an ACM certificate for `budget.<your-domain>` in `us-east-1` (DNS validation).
2. At Porkbun, add the validation CNAME shown in ACM; wait for *Issued*.
3. At Porkbun, add `CNAME budget → <distribution>.cloudfront.net`.
4. Set `APP_BASE_URL` accordingly and redeploy.

## CI/CD
- GitHub Actions `deploy.yml`: on tag `v*` or manual dispatch, assume an AWS role via GitHub OIDC (no stored AWS keys), run `cdk deploy --all --require-approval never` behind a GitHub Environment with required reviewer.

## Rollback
- Lambda code: redeploy the previous tag. Record schemas are strict, so code older than an additive field can't read items written with it (ADR-0015): e.g. rolling back past item 7 before Stage 8 (`feature-ai-health`) means first removing `lastAiIssue` from the Meta `sync#gmail` item (or sync stops on a validation error) and `noSuggestion` from the SourceEmails written since (or those emails fail to load).
- Data: DynamoDB point-in-time recovery is **off** by default (it costs money); enable it if the data ever matters beyond the sheet (the sheet is the system of record for budget rows).
