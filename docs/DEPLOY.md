# Deploying to AWS

Stage 9a: a manual `cdk deploy` from the owner's machine. Stage 9b adds the GitHub Actions pipeline and the custom domain. The why is in [ADR-0029](adr/0029-aws-shape.md).

## Shape
- CDK app in `infra/` (`pnpm cdk <command>`), region `us-east-1`, one environment (`prod`):
  - `BudgetHelper-Data`: the seven DynamoDB tables (`bh-prod-*`, from the same definitions as the local ones) and the raw-email bucket. Retained if the stack is deleted; the tables have deletion protection.
  - `BudgetHelper-App`: Worker (sync Lambda + a 15-minute EventBridge schedule), Api (API Lambda + HTTP API), Web (S3 + CloudFront; `/api/*` goes to the HTTP API), Ops (30-day logs, alarms emailed through SNS).
- **No VPC**, no reserved concurrency (the account's Lambda limit of 10 allows none; `lock#sync` keeps sync runs apart), no retries of the sync Lambda.
- The AWS Budget ($5, SETUP §4) is made by hand, not by CDK.

## Config: `.env.aws` → SSM
`.env.aws` (gitignored, mode 600) is the single source for AWS: the CDK app reads `ALARM_EMAIL` from it, `pnpm ssm:put` copies the rest into SSM, and the data commands use it to reach the AWS tables from your laptop. Make it from `.env.prod-local` (the real sheet's settings), then change:

| Key | Value |
|---|---|
| `DYNAMODB_ENDPOINT`, `BLOB_FS_DIR` | delete the lines |
| `TABLE_PREFIX` | `bh-prod-` (the CDK app and `ssm:put` refuse anything else) |
| `BLOB_STORE` / `BLOB_S3_BUCKET` | `s3` / the `BlobBucketName` output of the first deploy |
| `AWS_PROFILE` / `AWS_REGION` | `budget-helper` / `us-east-1` |
| `APP_BASE_URL` | the `AppUrl` output of the first deploy (`https://…cloudfront.net`; Stage 9b: the custom domain) |
| `GMAIL_RESOLVE_ACTION` | `label` ([ADR-0028](adr/0028-keep-label-trash-opt-in.md)) |
| `SUGGESTER` / `ANTHROPIC_MODEL_ID` | `anthropic` / `claude-haiku-5-5` (only the sync Lambda gets them; the API Lambda runs with `SUGGESTER=off`) |
| `ANTHROPIC_API_KEY` | the `budget-helper-prod` key (SETUP §4b), not the local one |
| `SESSION_JWT_SECRET` | a new one, never the local one: delete the line, then `printf 'SESSION_JWT_SECRET=%s\n' "$(openssl rand -base64 48)" >> .env.aws` |
| `ALARM_EMAIL` | where alarms are emailed (private; it gets a gitleaks rule, and is the one private value in the CloudFormation template, as the SNS subscription) |

Keep `GOOGLE_SERVICE_ACCOUNT_KEY_FILE`: `ssm:put` stores the file's JSON as `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`. Then `pnpm secrets:gitleaks` (new values get rules).

**SSM layout** (SecureString, AWS-managed `aws/ssm` key, standard tier: free): `/budget-helper/prod/<scope>/<KEY>`, one parameter per config key.

| Scope | Read by | Keys |
|---|---|---|
| `shared` | both Lambdas | identity and routing (`SELF_*`, `PARTNER_NAMES`, `VENMO_DIRECT_OWNER`, `CARD_ROUTES`, `CALCIO_SUBJECT_REGEX`), Gmail (`GMAIL_*`), Sheets (`GOOGLE_SERVICE_ACCOUNT_KEY_JSON`, `BUDGET_SPREADSHEET_ID`, `TAB_*`) |
| `api` | API Lambda | `APP_BASE_URL`, `LOGIN_OAUTH_CLIENT_ID`, `LOGIN_OAUTH_CLIENT_SECRET`, `SESSION_JWT_SECRET`, `PARTNER_REVIEW_LABEL`, `PARTNER_TAB_LABEL` |
| `sync` | sync Lambda | `SUGGESTER`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL_ID` |

The full placement of every key (including the ones CDK sets and the local-only ones) is `AWS_PLACEMENT` in `packages/adapters/src/aws-env.ts`. `pnpm ssm:put --dry-run` lists what would change (`create`, `update`, `unchanged`, `delete`; names only); without `--dry-run` it writes. It refuses a file with the wrong `TABLE_PREFIX`, a `DYNAMODB_ENDPOINT`, or a non-https `APP_BASE_URL`, and loads each Lambda's view of its config first, exactly as the Lambda will, so a missing key is reported before anything is written.

### Changing config
Edit `.env.aws`, `pnpm ssm:put`, then restart the Lambdas: they read SSM once per cold start, and a warm one keeps the old values (for up to hours). Any configuration update gives a function fresh instances; the description is one CDK doesn't manage:
```
for f in $(aws cloudformation describe-stacks --stack-name BudgetHelper-App --profile budget-helper --query "Stacks[0].Outputs[?OutputKey=='ApiFunctionName' || OutputKey=='SyncFunctionName'].OutputValue" --output text); do
  aws lambda update-function-configuration --function-name "$f" --description "config $(date -u +%FT%TZ)" --profile budget-helper >/dev/null
done
```
(Assumed to force fresh instances; checked at the first deploy, "First deploy" step 10.) A `pnpm cdk deploy` that changes the functions' code restarts them too.

## First deploy
Before you start: the AWS session is valid (`aws sso login --profile budget-helper`), `.env.aws` exists with `ALARM_EMAIL` and `TABLE_PREFIX=bh-prod-` (the CDK app refuses without them), and the checks are green on the branch.

1. **Build the web app**: `pnpm build:web` (the CDK app uploads `apps/web/dist/site` and refuses without it).
2. **Bootstrap CDK** (once per account and region): `pnpm cdk bootstrap --profile budget-helper`. It creates the `CDKToolkit` stack (an S3 bucket and roles CDK deploys through); nothing of the app's.
3. **Review**: `pnpm cdk diff --profile budget-helper`. The first diff adds everything: two stacks, 7 tables, 2 buckets, 2 Lambdas, the HTTP API, CloudFront, the schedule, SNS and 4 alarms; no VPC, no NAT gateway, no Secrets Manager, no KMS key.
4. **Deploy**: `pnpm cdk deploy --all --profile budget-helper`. CDK asks before IAM changes; answer `y`. CloudFront takes the longest (a few minutes). Note the outputs: `BudgetHelper-Data.BlobBucketName`, `BudgetHelper-App.AppUrl`, the function names.
   - Until step 7 the Lambdas have no config, so a scheduled sync fails at cold start (its log names the missing keys, never values) and the `SyncErrors` and `SyncStale` alarms may fire. They clear once sync works (steps 7–11).
5. **Confirm the alarm email**: AWS sends "AWS Notification - Subscription Confirmation" to `ALARM_EMAIL`; click its link. No alarm reaches you before that.
6. **Fill in `.env.aws`**: `BLOB_S3_BUCKET` = `BlobBucketName`, `APP_BASE_URL` = `AppUrl`. `pnpm config:check --env .env.aws` should show everything set.
7. **Write the config**: `pnpm ssm:put --dry-run`, check the list (every key `create`), then `pnpm ssm:put`.
8. **Google sign-in**: Google Cloud console → APIs & Services → Credentials → the web OAuth client (SETUP §2.6) → add the redirect URI `<AppUrl>/api/auth/google/callback`.
9. **Stop the local real-sheet setup for good** (start fresh, owner decision D1): in the local app, approve or reject what you can, and note the date of the oldest email still unfinished (Inbox and Needs attention). Then stop `pnpm dev:api --env .env.prod-local` (and any `sync:watch`), and don't restart it: two setups must never sync the same inbox. Rename the file so nothing can use it by accident: `mv .env.prod-local .env.prod-local.retired` (LOCAL_DEV).
10. **Data on AWS** (each prints `tables bh-prod-* on AWS us-east-1` first):
    ```
    pnpm migrate --env .env.aws
    pnpm users:add you@example.com --perms read,write,admin --env .env.aws
    pnpm users:add partner@example.com --perms read,write --env .env.aws
    pnpm rules:set ./my-rules.md --env .env.aws          # same text as the local active version (pnpm rules:show --text --env .env.prod-local, before step 9's rename, prints it)
    pnpm blobs:check --env .env.aws                      # putWorked, readBackMatches, missingKeyIsUndefined: all true
    pnpm sync:init --since <YYYY-MM-DD of the oldest unfinished email> --env .env.aws
    ```
    `sync:init --since` lists mail from that date, leaving out `label:processed` (finished locally) and Trash, so only what was unfinished comes back as suggestions (about one AI call each). Not `--from-now`, which would drop it. Merchant memory and History start empty (ADR-0029).
    Then restart the Lambdas ("Changing config" above) in case one cold-started before step 7, and check it worked: the next sync's log has no config error.
11. **Use it**: open the `AppUrl`, sign in, and click **Sync now** (or wait for the schedule). Check:
    - the suggestions match what was unfinished locally; the first approve writes a row with its chips and labels the email `processed` and read in Gmail;
    - an email opens in the viewer (HTML tab) with its styles and no console CSP errors;
    - within 2 hours of the first successful sync, `SyncStale` goes back to OK (CloudWatch → Alarms).

A run with a big backlog (over 500 new emails, e.g. a `--since` far back) stops with the flood breaker; finish it once from the laptop with `pnpm sync --allow-flood --env .env.aws`.

## Every later deploy
`pnpm build:web && pnpm cdk diff --profile budget-helper`, then `pnpm cdk deploy --all --profile budget-helper`. Changed config only: "Changing config" above, no deploy needed.

**A deploy that bumps a `*_SCHEMA_VERSION`**: stop the writers, migrate, deploy, start them again ([ADR-0015](adr/0015-schema-versions-and-migrations.md)). Old code still running after the migration can write items in the old shape that the recorded migration won't revisit, and a write during the migration makes it stop (re-run it; RUNBOOK). Reserved concurrency 0 stops a function (allowed even with the account's limit of 10):
```
aws lambda put-function-concurrency --function-name <SyncFunctionName> --reserved-concurrent-executions 0 --profile budget-helper
aws lambda put-function-concurrency --function-name <ApiFunctionName> --reserved-concurrent-executions 0 --profile budget-helper
pnpm migrate --env .env.aws
pnpm build:web && pnpm cdk deploy --all --profile budget-helper
aws lambda delete-function-concurrency --function-name <SyncFunctionName> --profile budget-helper
aws lambda delete-function-concurrency --function-name <ApiFunctionName> --profile budget-helper
```
A bump of the `vocab#` cache's version needs no migration (`migrate` is then a harmless no-op): its items are re-read from the sheet.

## Custom domain (Stage 9b)
1. CDK requests an ACM certificate for `budget.<your-domain>` in `us-east-1` (DNS validation).
2. At Porkbun, add the validation CNAME shown in ACM; wait for *Issued*.
3. At Porkbun, add `CNAME budget → <distribution>.cloudfront.net`.
4. Set `APP_BASE_URL` in `.env.aws`, `pnpm ssm:put`, restart the Lambdas ("Changing config"), and add the new redirect URI in Google Cloud.

## CI/CD (Stage 9b)
- GitHub Actions `deploy.yml`: on tag `v*` or manual dispatch, assume an AWS role via GitHub OIDC (no stored AWS keys), run `cdk deploy --all --require-approval never` behind a GitHub Environment with required reviewer. It will need `ALARM_EMAIL` as a secret (the CDK app reads it) and the web build.

## Rollback
- Lambda code: redeploy the previous commit (`git switch --detach <commit>`, `pnpm install`, `pnpm build:web`, `pnpm cdk deploy --all`). Record schemas are strict, so code older than an additive field can't read items written with it (ADR-0015): e.g. rolling back past item 7 before Stage 8 (`feature-ai-health`) means first removing `lastAiIssue` from the Meta `sync#gmail` item (or sync stops on a validation error) and `noSuggestion` from the SourceEmails written since (or those emails fail to load).
- Data: DynamoDB point-in-time recovery is **off** (it costs money); enable it if the data ever matters beyond the sheet (the sheet is the system of record for budget rows).

## Tearing down
`pnpm cdk destroy --all --profile budget-helper` removes the App stack and the Data stack's definition, but **keeps** the tables and the raw-email bucket (retained on purpose). To delete them too: turn off each table's deletion protection and delete it in the DynamoDB console, and empty and delete the bucket in S3. Delete the SSM parameters under `/budget-helper/prod/` separately (`aws ssm delete-parameters`), and `CDKToolkit` if nothing else uses CDK in the account.
