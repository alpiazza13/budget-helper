# ADR-0029: AWS shape: two stacks, config from SSM per Lambda, start fresh

- Status: accepted
- Date: 2026-12-02

## Context
Stage 9a puts the app on AWS (IMPLEMENTATION_PLAN Stage 9a). Several choices are hard to undo once deployed: how stacks reference each other (CloudFormation locks exported values), where private values live (a value in a CloudFormation template is stored in the account and shown in the console), and what the AWS tables start with. The plan left two questions open (the env file name, how local data moves to AWS) and assumed things that didn't hold: the account's Lambda concurrency limit is 10, so no function can reserve any (AWS keeps 10 unreserved), and the self-service quota request only accepts values above the 1000 default.

## Decision
- **Two stacks** (owner decision D4): `BudgetHelper-Data` holds what keeps data (the seven tables from `TABLES`/`toCreateTableInput`, `bh-prod-`; the raw-email bucket), retained if the stack is deleted, tables with deletion protection; `BudgetHelper-App` holds everything replaceable, as four constructs named after the plan's stacks (Worker, Api, Web, Ops). The only cross-stack references are App → Data, so the App stack can change freely.
- **Config on AWS** (`packages/adapters/src/aws-env.ts`): every config key is placed (`AWS_PLACEMENT`, checked at compile time):
  - Lambda environment variables hold only values CDK derives (table prefix, bucket, sync function name, `NODE_ENV`, `SSM_PREFIX`; the API Lambda's `SUGGESTER=off`). A test checks the synthesized template's variables against the placement, so a secret or private value can't reach a template.
  - Everything else is an SSM SecureString with the AWS-managed `aws/ssm` key (free; no KMS grant needed) at `/budget-helper/prod/<shared|api|sync>/<KEY>`. The API Lambda reads `shared` + `api` (sign-in secrets, `APP_BASE_URL`, the labels), the sync Lambda `shared` + `sync` (`SUGGESTER`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL_ID`): neither can read the other's secrets, and the API never sees the AI key. Read once per cold start (`loadLambdaEnv`); unknown or misplaced parameters, and a key in both places, stop the cold start with the key's name only.
  - The Sheets key's JSON is a new secret key, `GOOGLE_SERVICE_ACCOUNT_KEY_JSON`, instead of a file; exactly one of it and `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` may be set.
  - `pnpm ssm:put` writes the parameters from `.env.aws` (the AWS env file, owner's open question 1), after loading each Lambda's view of its config the way the Lambda will; it deletes parameters the file no longer sets.
  - `APP_BASE_URL` is in SSM, not CDK: the API Lambda would otherwise reference the CloudFront distribution, which references the API (a cycle), and Stage 9b's domain becomes an `ssm:put` plus a cold start.
- **The one private value in a template is `ALARM_EMAIL`**, the SNS subscription's endpoint (CloudFormation needs it there). `infra/` reads it from `.env.aws` at synth time; `cdk.out/` is gitignored.
- **No reserved concurrency** on either Lambda (the account limit of 10 allows none). `lock#sync` alone keeps sync runs apart: a second copy returns `locked` within a second, so a Sync now during a scheduled run does nothing (the scheduled run picks the mail up). The account limit itself caps concurrency at 10 until AWS raises it (it may, without notice; RUNBOOK).
- **No retries** of the sync Lambda (EventBridge Scheduler and async invokes): the next scheduled run is the retry.
- **Start fresh on AWS** (owner decision D1, open question 2): `rules:set`, `users:add`, then `sync:init --since <a date before the oldest unfinished email>`. Its listing skips `label:processed`, so only unfinished mail is suggested again. Merchant memory and History stay local. The local real-sheet setup is stopped first and not restarted.
- **The schedule is on from the first deploy** (owner decision D2), every 15 minutes.
- **Not in CDK**: the AWS Budget (owner decision D5: the hand-made one stays; budgets are account-wide); point-in-time recovery (off, DEPLOY); a secret header locking the HTTP API to CloudFront (below).
- **Logging stays `jsonLogger`**, not pino (DESIGN §13 had pino "from Stage 9"): it logs only the fields passed to it, so pino's redaction paths would add a dependency without removing a risk.

## Alternatives considered
- **Five stacks as planned**: more cross-stack exports, each one locking its resource against replacement, for no gain at this size.
- **A data copy script** (local tables and blobs → AWS): keeps memory and History, but it is a one-off tool writing production data for a few days' worth of memory that refills from approvals.
- **Grouped SSM parameters** (DEPLOY's earlier sketch: one JSON per credential, one `private-config`): fewer parameters, but a mapping to maintain by hand; one parameter per config key reuses the config's own validation and placement test.
- **The service-account key written to `/tmp` at cold start**: no new key, but the credential would sit on disk.
- **Secrets Manager**: $0.40 per secret per month (DESIGN §14 cost traps).
- **A support case to restore the 1000 limit and reserve 1 for sync**: possible later (RUNBOOK); not worth the wait now, since the lock already does the job.
- **A secret origin header between CloudFront and the HTTP API**: the Lambda would still run to check it (no saving), sessions are `__Host-` cookies on the CloudFront host, and every write needs the CSRF header. Throttling (20 requests/s, burst 40) bounds a flood.
- **Workload identity federation for the AI** (owner decision D3: not now): no stored key, but Console setup and a second client path in `createAnthropicClient`.

## Consequences
- A config change is `ssm:put` plus a cold start; warm Lambdas keep the old values (DEPLOY "Changing config").
- A new config key doesn't compile until it is placed; a key placed in a Lambda's environment can't be secret or private (test).
- Tearing down data is manual: the Data stack's tables and bucket survive `cdk destroy`, and the tables need deletion protection turned off first.
- The public HTTP API endpoint can be flooded up to the throttle: bounded (roughly $100 a month at a sustained 20 requests/s) and shared with real users, so a flood can also make the app slow. Only the hand-made Budget alarm would notice the cost (RUNBOOK "Alarms").
- `SyncStale` alarms until the first successful run after deploy, and whenever sync stops advancing the cursor.
