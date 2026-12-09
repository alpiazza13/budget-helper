# Deploying to AWS

Stage 9a: a manual `cdk deploy` from the owner's machine ("First deploy"). Stage 9b: the custom domain, and releases through a GitHub Actions run the owner starts ("Pipeline", "Releasing"). The why is in [ADR-0029](adr/0029-aws-shape.md) and [ADR-0030](adr/0030-deploy-pipeline.md).

## Shape
- CDK app in `infra/` (`pnpm cdk <command>`), region `us-east-1`, one environment (`prod`):
  - `BudgetHelper-Data`: the seven DynamoDB tables (`bh-prod-*`, from the same definitions as the local ones) and the raw-email bucket. Retained if the stack is deleted; the tables have deletion protection.
  - `BudgetHelper-App`: Worker (sync Lambda + a 15-minute EventBridge schedule), Api (API Lambda + HTTP API), Web (S3 + CloudFront; `/api/*` goes to the HTTP API; with `WEB_DOMAIN`, the custom domain, and every other host redirected to it), Ops (30-day logs, alarms emailed through SNS).
  - `BudgetHelper-Cert` (Stage 9b, only with `WEB_DOMAIN`): the domain's ACM certificate, DNS-validated at Porkbun.
  - `BudgetHelper-Deploy` (Stage 9b, only with `GITHUB_REPO`, deployed from the laptop only): GitHub's OIDC provider and the role the pipeline uses.
- **No VPC**, no reserved concurrency (the account's Lambda limit of 10 allows none; `lock#sync` keeps sync runs apart) except 0, which `pnpm lambdas:stop` sets to stop them ("Releasing"), no retries of the sync Lambda.
- The AWS Budget ($5, SETUP §4) is made by hand, not by CDK.

## Config: `.env.aws` → SSM
`.env.aws` (gitignored, mode 600) is the single source for AWS: the CDK app reads `ALARM_EMAIL` from it, `pnpm ssm:put` copies the rest into SSM, and the data commands use it to reach the AWS tables from your laptop. Make it from `.env.prod-local` (the real sheet's settings), then change:

| Key | Value |
|---|---|
| `DYNAMODB_ENDPOINT`, `BLOB_FS_DIR` | delete the lines |
| `TABLE_PREFIX` | `bh-prod-` (the CDK app and `ssm:put` refuse anything else) |
| `BLOB_STORE` / `BLOB_S3_BUCKET` | `s3` / the `BlobBucketName` output of the first deploy |
| `AWS_PROFILE` / `AWS_REGION` | `budget-helper` / `us-east-1` |
| `APP_BASE_URL` | the `AppUrl` output of the first deploy (`https://…cloudfront.net`); with a custom domain, exactly `https://<WEB_DOMAIN>` (`ssm:put` refuses anything else) |
| `WEB_DOMAIN` | Stage 9b: the app's hostname, e.g. `budget.example.com` (lowercase, no `https://`); private, with a gitleaks rule. Read only by the CDK app ("Custom domain") |
| `GITHUB_REPO` | Stage 9b: this repository, whose `main` may deploy, as its OIDC token names it: `owner/repo`, or `owner@<id>/repo@<id>` with GitHub's immutable subject ("Pipeline" step 1). Read only by the CDK app, for the Deploy stack |
| `GMAIL_RESOLVE_ACTION` | `label` ([ADR-0028](adr/0028-keep-label-trash-opt-in.md)) |
| `SUGGESTER` / `ANTHROPIC_MODEL_ID` | `anthropic` / `claude-haiku-5-5` (only the sync Lambda gets them; the API Lambda runs with `SUGGESTER=off`) |
| `ANTHROPIC_API_KEY` | the `budget-helper-prod` key (SETUP §4b), not the local one |
| `SESSION_JWT_SECRET` | a new one, never the local one: delete the line, then `printf 'SESSION_JWT_SECRET=%s\n' "$(openssl rand -base64 48)" >> .env.aws` |
| `ALARM_EMAIL` | where alarms are emailed (private; it gets a gitleaks rule, and is the one private value in the CloudFormation template, as the SNS subscription) |

Keep `GOOGLE_SERVICE_ACCOUNT_KEY_FILE`: `ssm:put` stores the file's JSON as `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`. Then `pnpm secrets:gitleaks` (new values get rules).

**SSM layout** (SecureString, AWS-managed `aws/ssm` key, standard tier: free): `/budget-helper/prod/<scope>/<KEY>`, one parameter per config key.

| Scope | Read by | Keys |
|---|---|---|
| `shared` | both Lambdas | identity and routing (`SELF_*`, `PARTNER_NAMES`, `VENMO_DIRECT_OWNER`, `CARD_ROUTES`, `CALCIO_SUBJECT_REGEX`), Gmail (`GMAIL_*`), Sheets (`GOOGLE_SERVICE_ACCOUNT_KEY_JSON`, `BUDGET_SPREADSHEET_ID`, `TAB_*`, `MFA_MONEY_OWES_HEADERS`) |
| `api` | API Lambda | `APP_BASE_URL`, `LOGIN_OAUTH_CLIENT_ID`, `LOGIN_OAUTH_CLIENT_SECRET`, `SESSION_JWT_SECRET`, `PARTNER_REVIEW_LABEL`, `PARTNER_TAB_LABEL`, `APP_NAME` |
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
    pnpm users:add you@example.com --perms read,write,admin,site_name --env .env.aws
    pnpm users:add partner@example.com --perms read,write,site_name --env .env.aws   # site_name: sees APP_NAME (issue #46)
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

## Releasing (every later deploy)
After merging a PR: GitHub → **Actions → Deploy → Run workflow**, branch `main`:
1. Mode **`diff`**. The run checks the migrations ("All N migration(s) are applied on AWS."), then prints `cdk diff` for `BudgetHelper-Data`, `-Cert` and `-App`. Read it: what you expect from the PR, and nothing touching IAM or the tables you didn't expect. (Lines "could not be used to assume '…lookup-role…'" and "Lookup role … was not assumed. Proceeding with default credentials." are expected: the pipeline doesn't get CDK's read-everything lookup role, and reads its stacks' templates with its own role instead, ADR-0030.) A change to the web app shows `Custom::CDKBucketDeployment Web/SiteDeployment/CustomResource … may be replaced` with `SourceObjectKeys (may cause replacement)`: expected and harmless. It is CDK's upload step, not the web bucket. CloudFormation can't tell ahead of time how a changed input is handled, and the deploy updates it in place (`UPDATE_COMPLETE`, first seen in the issue #39 release): it copies the new files, removes the old ones and refreshes CloudFront. Even a real replacement would delete nothing, since CDK keeps the files by default (`retainOnDelete`).
2. Mode **`deploy`**: the same checks, then `cdk deploy` of those three stacks (about 5–10 minutes; CloudFront is the slow part). A code change restarts the Lambdas, so new config is read too.

Starting the run is the approval (the repository is private on GitHub Free: no required reviewers, ADR-0030). A run refuses anything but `main`; a second one waits for the first. From the laptop it still works the old way: `pnpm build:web && pnpm cdk diff --profile budget-helper`, then `pnpm cdk deploy --all --profile budget-helper` (with `GITHUB_REPO` set this includes the Deploy stack). Changed config only: "Changing config" above, no deploy needed.

**A release that adds a required config key** (e.g. `TAB_MFA_MONEY_TITLE` and `MFA_MONEY_OWES_HEADERS`, issue #40): add the keys to `.env.aws` and `pnpm secrets:gitleaks`, check the Actions `diff`, then run `pnpm ssm:put` **from the merged `main`** (`git switch main && git pull` first: an older checkout doesn't know the new keys and skips them without a word; its output must list both keys, as `create` the first time) and start the `deploy` **right after**. Neither order is gap-free: the old code refuses SSM parameters it doesn't know (`unexpected SSM parameter`), and the new code refuses to start without its required keys. Putting the keys first keeps the gap small: warm Lambdas read SSM only at their cold start, so they keep working, and only a cold start of the old code fails until the deploy (5–10 minutes) has replaced it. A failed cold start can raise `ApiErrors` or `SyncErrors` once; they clear by themselves. After the deploy, **reload any open app tab**: the old web app can't read the new sync status, tab list or MFA rows (the contracts are strict), so it shows errors until reloaded. Nothing is written wrongly meanwhile.

**A release that adds an optional config key** (e.g. `TAB_GROCERY_STORES_TITLE`, issue #43): the other way round, with no gap. Deploy first: the new code runs without the key (here: no store list; a `groceries` row still needs a store). Then add the key to `.env.aws`, `pnpm ssm:put` from the merged `main` (the output lists the key as `create`) and restart the Lambdas ("Changing config" above). Putting it first would make the old code's cold starts refuse it (`unexpected SSM parameter`) until the deploy.

**A release that adds a permission** (e.g. `site_name`, issue #46): deploy first, then grant it from the merged `main` with `pnpm users:add <email> --perms … --env .env.aws` (an older checkout's CLI refuses the permission as unknown). Every request re-reads the user record, and older code refuses a permission it doesn't know, so granting it first would lock that user out until the deploy. A browser tab left open across the deploy and the grant still runs the old web app, which refuses the new `/me`: reload it. Rolling back past such a release: see "Rollback".

**A deploy that bumps a `*_SCHEMA_VERSION`**: stop the writers, migrate, deploy, start them again ([ADR-0015](adr/0015-schema-versions-and-migrations.md)). Old code still running after the migration can write items in the old shape that the recorded migration won't revisit, and a write during the migration makes it stop (re-run it; RUNBOOK). The pipeline's migration guard refuses to deploy until the migration is recorded, but it can't tell whether the Lambdas were stopped first:
```
pnpm lambdas:stop                 # sync stopped, api stopped; waits 45 s, then for a run in progress; "safe to migrate"
pnpm migrate --env .env.aws
# Actions → Deploy → Run workflow → deploy   (or the laptop's pnpm cdk deploy --all)
pnpm lambdas:start                # sync running, api running
```
`lambdas:stop` sets both functions' reserved concurrency to 0 (allowed even with the account's limit of 10), so AWS starts no new run. What already started carries on, so it waits 45 s (an approve in flight writes for up to 29 s; a sync may still be starting up) and then until no sync holds `lock#sync` (at most 21 minutes; past that it exits with an error, so `migrate` doesn't start). Meanwhile no sync runs (scheduled invokes are dropped, or held by AWS and run after `start`; either way after the migration, and extra copies just find `lock#sync` held) and the app answers errors until `start`. Over 2 hours, `SyncStale` emails you; it clears after the next sync. `pnpm lambdas:status` shows the state. A bump of the `vocab#` cache's version needs no migration (`migrate` is then a harmless no-op): its items are re-read from the sheet.

## Custom domain (Stage 9b, once)
The app moves from `https://…cloudfront.net` to `https://budget.<your-domain>` ([ADR-0030](adr/0030-deploy-pipeline.md)), or to the bare `https://<your-domain>` (then use the bare domain wherever these steps say `budget.<your-domain>`, and see step 5). Porkbun's record form calls the value field **Target**. Needs: a domain at Porkbun with its DNS at Porkbun (the default; keep WHOIS privacy on), the AWS session, and Google Cloud console access. Steps 4–7 break sign-in for a few minutes (the old address redirects to the new one before `APP_BASE_URL` names it), so do them in one sitting.
1. **Config**: in `.env.aws`, `WEB_DOMAIN=budget.<your-domain>` (lowercase, no `https://`). Then `pnpm config:check --env .env.aws` (`WEB_DOMAIN set`) and `pnpm secrets:gitleaks` (a rule for the hostname and the domain under it). Add both to the `PRIVATE_TERMS` repository secret (SETUP §5), so CI scans for them too.
2. **Review**: `pnpm build:web && pnpm cdk diff --profile budget-helper`. Expect a new stack `BudgetHelper-Cert` (one certificate), and in `BudgetHelper-App` the distribution's aliases and certificate, the viewer-request function's code, and a new output `DistributionDomainName`. Nothing else.
3. **Certificate**: `pnpm cdk deploy BudgetHelper-Cert --profile budget-helper`. It waits (minutes to hours) until the domain is validated. Find the record: AWS console (region us-east-1) → Certificate Manager → the pending certificate → *Domains* (a CNAME name `_<hash>.budget.<your-domain>.` and a value `_<hash>.<…>.acm-validations.aws.`), or CloudFormation → `BudgetHelper-Cert` → Events ("Content of DNS Record is: …"). At Porkbun → the domain → **DNS** → add a record: type `CNAME`, host = the name **without** `.<your-domain>.` at the end (Porkbun adds it), target = the value without its trailing dot. ACM issues the certificate a few minutes later and the deploy finishes. Leave the record in place: ACM renews with it.
4. **CloudFront**: `pnpm cdk deploy BudgetHelper-App --profile budget-helper` (a few minutes). Note the `DistributionDomainName` output (`d…cloudfront.net`).
5. **DNS**: at Porkbun, add a record: type `CNAME`, host `budget`, target the `DistributionDomainName` (the distribution keeps its `d…cloudfront.net` address, so during step 4 you can already read it from the CloudFront console or the `AppUrl` output of the earlier deploy). For the **bare domain**, DNS allows no CNAME: first delete Porkbun's parking records for it (host empty: `ALIAS`/`A`/`AAAA` to `pixie.porkbun.com`; the `*` one too, optionally), then add type `ALIAS`, host empty, target the `DistributionDomainName`. Never an `A` record: CloudFront's addresses change. Keep the validation CNAME from step 3. Check: `dig +short budget.<your-domain>` names CloudFront, and `curl -sI https://budget.<your-domain>/` answers `200`.
6. **Google sign-in**: Google Cloud console → APIs & Services → Credentials → the web OAuth client (SETUP §2.6) → add the redirect URI `https://budget.<your-domain>/api/auth/google/callback`. Keep the old one until step 8.
7. **`APP_BASE_URL`**: in `.env.aws`, `APP_BASE_URL=https://budget.<your-domain>`; `pnpm ssm:put --dry-run` (one `update`: `APP_BASE_URL`), `pnpm ssm:put`, then restart the Lambdas ("Changing config").
8. **Check**: open `https://budget.<your-domain>`, sign in, **Sync now**. Opening the old `…cloudfront.net` address (any path) lands on the same path on the domain. Then remove the old redirect URI from the Google client.

**Changing the domain later**: the App stack uses the certificate through a CloudFormation export, so the Cert stack can't replace it while it's in use. Remove `WEB_DOMAIN` and deploy `BudgetHelper-App` (the app is back on its CloudFront address), then set the new `WEB_DOMAIN` and run steps 2–8 again; delete the old validation CNAME at Porkbun.

## Pipeline (Stage 9b, once)
GitHub Actions deploys with short-lived AWS credentials from GitHub's OIDC (no AWS keys in GitHub; [ADR-0030](adr/0030-deploy-pipeline.md)). Needs the custom domain first (the pipeline refuses to run without `WEB_DOMAIN`).
1. **Config**: in `.env.aws`, `GITHUB_REPO` = this repository exactly as its OIDC token names it. Run `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (`git remote get-url origin` shows `<owner>/<repo>`). If it shows `"use_immutable_subject":true`, the repository uses GitHub's immutable subject (new repositories do): copy `sub_claim_prefix` without its `repo:`, e.g. `GITHUB_REPO=someone@111/budget-helper@222`. Otherwise `GITHUB_REPO=<owner>/<repo>`. A mismatch fails the first run with "Not authorized to perform sts:AssumeRoleWithWebIdentity" (RUNBOOK).
2. **Trust, from the laptop**: `pnpm cdk diff BudgetHelper-Deploy --profile budget-helper` shows one OIDC provider (`token.actions.githubusercontent.com`), one role `budget-helper-github-deploy` and its policy (assume the CDK deploy and file-publishing roles; `DescribeStacks` and `GetTemplate` on the Data, Cert and App stacks; `GetItem` on `bh-prod-Meta` for `migration#*`). Then `pnpm cdk deploy BudgetHelper-Deploy --profile budget-helper` (answer `y` to the IAM changes) and note the `DeployRoleArn` output. The pipeline never deploys this stack.
3. **Repository secrets** (GitHub → Settings → Secrets and variables → Actions → *New repository secret*, or `gh secret set <NAME>`, which asks for the value): `AWS_DEPLOY_ROLE_ARN` (the output), `ALARM_EMAIL` and `WEB_DOMAIN` (the same values as `.env.aws`). Never paste them anywhere else.
4. **First run**: Actions → Deploy → Run workflow → `main`, mode `diff`. Expect "All 2 migration(s) are applied on AWS." and a diff with no changes if the laptop deployed the same commit (otherwise the changes since).
5. Then mode `deploy`, and open the app to check it still works.

## Rollback
- Lambda code: the pipeline deploys only `main`'s latest commit, so either revert the change in a PR and release it ("Releasing"), or redeploy the previous commit from the laptop (`git switch --detach <commit>`, `pnpm install`, `pnpm build:web`, `pnpm cdk deploy --all`). Record schemas are strict, so code older than an additive field can't read items written with it (ADR-0015): e.g. rolling back past item 7 before Stage 8 (`feature-ai-health`) means first removing `lastAiIssue` from the Meta `sync#gmail` item (or sync stops on a validation error) and `noSuggestion` from the SourceEmails written since (or those emails fail to load). Rolling back past issue #43 (grocery stores) means first removing the `grocery_store` warnings from the Suggestions written since (or those suggestions fail to load); its Meta `grocery-stores` item can stay, since older code never reads it. Rolling back past issue #46 (the private site name) means first taking `site_name` away from every user who has it, with this version's CLI (`pnpm users:add <email> --perms read,write[,admin] --env .env.aws`). Otherwise the older API can't read those users and they can't sign in, and the older CLI can't repair it either, since it reads the user first.
- Data: DynamoDB point-in-time recovery is **off** (it costs money); enable it if the data ever matters beyond the sheet (the sheet is the system of record for budget rows).

## Tearing down
`pnpm cdk destroy --all --profile budget-helper` removes the App, Cert and Deploy stacks (the last only with `GITHUB_REPO` set; delete the repository secrets too) and the Data stack's definition, but **keeps** the tables and the raw-email bucket (retained on purpose). To delete the tables and the bucket too: turn off each table's deletion protection and delete it in the DynamoDB console, and empty and delete the bucket in S3. Delete the SSM parameters under `/budget-helper/prod/` separately (`aws ssm delete-parameters`), and `CDKToolkit` if nothing else uses CDK in the account. With a custom domain, remove its two CNAMEs at Porkbun (the certificate's validation record and `budget`).
