# ADR-0030: Deploy pipeline: a manual GitHub Actions run from main, OIDC to AWS; a custom domain with its own certificate stack

- Status: accepted
- Date: 2026-12-03

## Context
Stage 9b moves deploys off the owner's laptop and puts the app on its own domain (IMPLEMENTATION_PLAN Stage 9b). The plan assumed a GitHub Environment with the owner as **required reviewer**, so a merge to `main` would deploy once approved. The repository is private and the account is on **GitHub Free**, and GitHub's docs say: "If you are on a GitHub Free, GitHub Pro, or GitHub Team plan, required reviewers are only available for public repositories", and on Free a private repository can't have environments (nor environment secrets, nor deployment-branch rules) at all. A deploy also can't run a data migration safely by itself (ADR-0015: writers stopped first), and CDK's bootstrap gives CloudFormation administrator rights, so whoever can start a deploy can change anything in the account.

## Decision
- **Deploys start by hand** (owner decision D1): `.github/workflows/deploy.yml` has only `workflow_dispatch`, with `mode` `diff` (prints `cdk diff`) or `deploy`. The owner runs `diff`, reads it, then runs `deploy`. Starting the run is the approval. It refuses any ref but `refs/heads/main`, runs one at a time (`deploy-prod`) and is never cancelled mid-way. It deploys exactly `BudgetHelper-Data`, `BudgetHelper-Cert` and `BudgetHelper-App` (`PIPELINE_STACKS`, tied to the workflow by a test).
- **No AWS keys in GitHub**: GitHub's OIDC provider and the role `budget-helper-github-deploy`, in the `BudgetHelper-Deploy` stack. The role's trust is exactly `aud = sts.amazonaws.com` and `sub = repo:<GITHUB_REPO>:ref:refs/heads/main` (owner decision D1b: Free, so no `environment:` subject). It may assume CDK's deploy and file-publishing roles, and `GetItem` the `migration#*` keys of `bh-prod-Meta` (key attribute only). Not CDK's lookup role: it carries AWS's `ReadOnlyAccess` (only `kms:Decrypt` is denied, and the tables and buckets use AWS-owned keys), so it could read every table and raw email in one call; the app makes no CDK lookups, and `cdk diff` falls back to the deploy role (review).
- **The pipeline doesn't touch its own trust** (owner decision D4): the Deploy stack is deployed from the owner's laptop only. `main.ts` doesn't build it inside GitHub Actions, the workflow names its stacks explicitly, and only `deploy.yml` may request an OIDC token (a test), since the role trusts any workflow running on `main`. These prevent accidents, not intent: see below.
- **Accepted risk** (owner decision D4): through CDK's bootstrap, a deploy can create or change any resource, the Deploy stack included (the CloudFormation execution role is `AdministratorAccess`). So **whoever can put code on `main` controls the AWS account**. On GitHub Free a private repository has no branch protection or rulesets, so anyone with write access could push to `main` directly; today that is the owner alone. Bounded by: the role trusting only `main`, `deploy.yml` being the only workflow that asks for a token (tested), and deploys starting only by hand. Not narrowed now: that means re-bootstrapping with a custom execution policy kept in step with every stack, or customising GitHub's OIDC subject to name the workflow file (`job_workflow_ref`), worth doing if anyone else ever gets write access.
- **Migration guard** (owner decision): before `cdk diff` or `deploy`, `pnpm deploy:check-migrations` fails unless every file in `scripts/migrations/` is recorded as applied on AWS. The pipeline never runs `migrate` itself: that needs write access to the real tables and the Lambdas stopped first. `pnpm lambdas:stop` / `lambdas:start` (reserved concurrency 0 / removed; `stop` then waits 45 s for requests already in flight, an approve or a sync still starting, and then until `lock#sync` is free) make that procedure two commands (DEPLOY).
- **Secrets**: repository secrets `AWS_DEPLOY_ROLE_ARN`, `ALARM_EMAIL` and `WEB_DOMAIN` (masked in logs). The workflow fails if `ALARM_EMAIL` or `WEB_DOMAIN` is empty, and `main.ts` refuses to synth without `WEB_DOMAIN` inside GitHub Actions, because a synth without it would take the domain off CloudFront.
- **Custom domain** (`WEB_DOMAIN`, private, a generated gitleaks rule; DNS stays at Porkbun, no Route 53):
  - The ACM certificate is in its own stack, `BudgetHelper-Cert` (owner decision D2), validated by a CNAME the owner adds at Porkbun, so a slow DNS step can't hold up or roll back the App stack. The App stack references it (a CloudFormation export).
  - CloudFront serves the domain, and its viewer-request function sends any other host (the old `…cloudfront.net` address) to the same path on the domain with a 301 (owner decision D3): sign-in works only on the host `APP_BASE_URL` names, since its cookies are per host.
  - `APP_BASE_URL` stays in SSM; `ssm:put` refuses one other than `https://<WEB_DOMAIN>` once `WEB_DOMAIN` is set.
  - The domain is now the second private value in the templates (the alias, the certificate and the redirect), after `ALARM_EMAIL` (ADR-0029); `cdk.out/` stays gitignored.

## Alternatives considered
- **Deploy on every merge** (the merge is the approval): fewest clicks, but no diff is seen before it applies, and a schema-bump PR would deploy before `migrate` unless the owner remembers the order.
- **Make the repository public** (required reviewers are free there): the plan as written, but issues, PR discussion and history become public, which is hard to undo.
- **A GitHub plan with required reviewers on private repos**: Enterprise only; not worth the cost for one person.
- **Third-party "manual approval" actions** (approve by issue comment): another dependency with write access to the repo, for what a manual run already gives.
- **A `diff` job with a read-only role on every merge**: needs a second trust that can't be told apart from the deploy job's (both run on `main`) without customising GitHub's OIDC subject; the manual `diff` run covers it.
- **The certificate inside the App stack**: one stack fewer, but a missing CNAME stalls, then rolls back, the whole app deploy.
- **A hand-made certificate** (ARN in `.env.aws`): no waiting deploy, but a resource CDK doesn't track.
- **The pipeline running `migrate`**: write access to production data from CI, and a half-failed migration would need a person anyway.

## Consequences
- A release is: merge, then Actions → Deploy → `diff`, then `deploy` (about 5 to 10 minutes; CloudFront is the slow part).
- Before the domain exists, the pipeline can't run (it requires `WEB_DOMAIN`); laptop deploys still work.
- Changing the domain later means a new certificate while the App stack still uses the old one's export: deploy the App stack without the alias first, then the new domain (DEPLOY "Custom domain"). It can't be done in one deploy: CloudFormation won't change an export another stack still imports.
- The migration guard can't check that the Lambdas were stopped; DEPLOY's procedure does that.
- If the account moves to a plan with environments, add an environment `prod` with a required reviewer and switch the trust's subject to `environment:prod`.
