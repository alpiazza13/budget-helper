# One-time setup

Everything here is done once per environment. Record anything non-obvious you discover back into this file.

## 1. Spreadsheets
1. In Google Sheets, **File → Make a copy** of the real Budget spreadsheet → name it `Budget (dev)` (don't share it with the original's collaborators). Keep the data and the formulas to the right of it: later stages read recent rows (vocabulary, style examples, reimbursement candidates), and the next-row logic must see the real layout. Local development only ever points at this copy. The title must contain `(dev)`: `pnpm test:live` refuses any other spreadsheet.
2. Note both spreadsheet IDs (the long ID in the URL). The dev ID goes in `.env` as `BUDGET_SPREADSHEET_ID`; the real ID goes only into SSM at deploy time.

## 2. Google Cloud project
1. Create a project (e.g. `budget-helper`) at console.cloud.google.com.
2. **Enable APIs**: Gmail API, Google Sheets API.
3. **OAuth consent screen**: External, app name "Budget Helper", your email as support/developer contact. Scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/gmail.modify`.
4. **Test users** (while the app is in *Testing*): Audience → Test users → add the **budget inbox** address. Only listed accounts can approve the app, and the inbox is the account that grants Gmail access (it gives the inbox no access to the app or the Cloud project).
5. **Publishing status**: Google OAuth apps left in *Testing* issue refresh tokens that expire after about 7 days, which would break sync weekly. For a personal app, move it to *In production* (**Audience → Publish app**) and accept the "unverified app" warning when you authorize. Don't submit for verification.
   - Publishing requires an app name, a support email, a **homepage URL** and a **privacy policy URL** (Branding page). Because they're public, they live in a separate public repo (`budget-helper-site`, served by GitHub Pages at `https://<github-user>.github.io/budget-helper-site/` and `…/privacy.html`), never in this repo, and contain nothing private. Add `<github-user>.github.io` under **Branding → Authorized domains**.
   - Found 2026-11-22: with those filled in, publishing with the restricted `gmail.modify` scope showed no blocking notice.
   - Tokens issued while the app was in *Testing* still expire: re-run `pnpm gmail:authorize` (§3) after publishing.
6. **OAuth clients**:
   - `budget-helper-login`: type *Web application*. Authorized redirect URIs: `http://localhost:5173/api/auth/google/callback` (the web app, Stage 7a on), `http://localhost:8787/api/auth/google/callback` (the API on its own, used until 7a and harmless to keep) and the production URL in Stage 9. The app builds the URI from `APP_BASE_URL`, which must match one of these exactly (Google shows `redirect_uri_mismatch` otherwise). → `LOGIN_OAUTH_CLIENT_ID/SECRET` in `.env`.
   - Session secret: `SESSION_JWT_SECRET` signs the session and sign-in cookies. Write a random one into `.env` without printing it: `s=$(openssl rand -base64 48 | tr -d '\n'); sed -i '' "s|^SESSION_JWT_SECRET=.*|SESSION_JWT_SECRET=$s|" .env; unset s` (macOS `sed`; it edits the existing `SESSION_JWT_SECRET=` line from `.env.example`, so check with `pnpm config:check`). Changing it signs everyone out.
   - `budget-helper-gmail`: type *Desktop app* (used only by the loopback authorize script). → `GMAIL_OAUTH_CLIENT_ID/SECRET`.
7. **Service account** for Sheets: IAM → Service accounts → create `budget-sheets` with **no project roles** (it needs access to the spreadsheet only). Keys → Add key → JSON → save as `secrets/sheets-sa.json` (gitignored; `chmod 600`). Share **only** `Budget (dev)` (and, at cut-over, the real Budget) with the service account's email as **Editor**, with "Notify people" off. Check it with `LIVE_TESTS=1 pnpm test:live` (see LOCAL_DEV): a `PERMISSION_DENIED` there means the spreadsheet isn't shared with the service account.

## 3. Gmail refresh token (budget inbox)
```bash
pnpm gmail:authorize
```
Needs `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET` and `GMAIL_ACCOUNT` in `.env`. A browser opens. Sign in **as the budget inbox account** (not your personal one); Google warns "Google hasn't verified this app" → **Continue**, then approve `gmail.modify`. The script writes the refresh token straight into `.env` as `GMAIL_REFRESH_TOKEN` (it is never printed) and refuses, and revokes, a token for any account other than `GMAIL_ACCOUNT`. Then run `pnpm config:check` and `pnpm secrets:gitleaks`. While the app is in *Testing* the token expires after about 7 days: fine for capturing fixtures, not for sync. Redo this if you see `invalid_grant` (see RUNBOOK).

Then, signed in to Gmail as the budget inbox, turn **Conversation View off** (web: Settings → See all settings → General → Conversation View → off → Save changes; the Gmail phone app has its own Conversation view switch in its Settings). The app labels and marks read one email at a time, never a thread (DESIGN §11). With conversations on, Gmail shows a thread with every label of any of its emails, and as unread while any of them is, so a thread half done looks `processed` and unread (issue #22).

## 4. AWS account
1. Create an AWS account (or reuse one). Turn on MFA for root. Create an admin **IAM Identity Center** user for yourself; this isn't a classic IAM user with access keys, so no permanent secret sits on disk:
   1. IAM Identity Center → choose the region you use for `AWS_REGION` → **Enable** (organization instance).
   2. **Users → Add user** (yourself); accept the email invite, set a password and MFA.
   3. **Permission sets → Create** → predefined `AdministratorAccess`.
   4. **AWS accounts** → your account → **Assign users or groups** → your user with that permission set.
   5. Dashboard → copy the **AWS access portal URL** (the IPv4-only one, `https://d-…awsapps.com/start`).
2. Configure the CLI profile `budget-helper`: `aws configure sso --profile budget-helper` (session name `budget-helper`, the portal URL, the Identity Center region, the account and `AdministratorAccess`, default region = `AWS_REGION`, output `json`). Set `AWS_PROFILE=budget-helper` in `.env`. Sessions expire after some hours: `aws sso login --profile budget-helper` renews them.
3. **Billing guardrail**: create an AWS Budget of $5/month with an email alert now. Don't wait for Stage 9. (AI spending isn't on the AWS bill: it is capped in the Anthropic Console, §4b.) CDK doesn't create or manage it (ADR-0029).
   - **Lambda concurrency**: a new account may have a limit of 10 concurrent executions instead of AWS's default of 1000; the app works with 10 (no reserved concurrency, ADR-0029). The command to check it is in RUNBOOK "Lambda concurrency". (This account: 10, checked 2026-12-02.)
   - **CDK bootstrap** (Stage 9a, once per account and region) is the first step of [DEPLOY](DEPLOY.md) "First deploy".
4. **Leftovers from the Bedrock setup** (only if you followed this section before 2026-12-01, when the AI moved to Anthropic's API, ADR-0027). Delete them in this order, since the budget action points at the role and the policy: Budgets → your $5 budget → *Actions* → delete the action (keep the budget and its alert); IAM → Roles → delete `budget-helper-bedrock` and `budget-helper-budgets-actions`; IAM → Policies → delete `budget-helper-bedrock-kill-switch` (if AWS says it's attached, the action fired at some point: check the bill first); remove `[profile budget-helper-bedrock]` from `~/.aws/config` and the `BEDROCK_*` lines from `.env`. `aws sts get-caller-identity --profile budget-helper-bedrock` should then fail with "profile not found". (Done by the owner on 2026-12-01.)

## 4b. Anthropic API (the AI)
The suggester calls Claude through Anthropic's API ([ADR-0027](adr/0027-anthropic-api-direct.md)). Billing is prepaid in the Anthropic Console, separate from AWS.
1. **Account**: sign up or sign in at [console.anthropic.com](https://console.anthropic.com) (a personal organization is fine).
2. **Prepaid credit, the hard cap**: Settings → Billing → buy credit ($10, owner decision D3) and make sure **auto-reload is off**. When the credit runs out every AI call fails, and sync carries on with placeholders (RUNBOOK). At normal use (10–20 emails a day, about $0.0012 a call; DESIGN §12) $10 lasts a year or more.
3. **Workspace**: Settings → Workspaces → *Create workspace* `budget-helper` → its *Limits* → a monthly spend limit of **$5**, rate limits left at their defaults. The workspace keeps this app's keys and usage apart from anything else in the organization.
4. **API key**: API keys → *Create key* in the `budget-helper` workspace, named after where it runs (`budget-helper-local` here; Stage 9 gets its own `budget-helper-prod`, so revoking one never breaks the other), with an expiry (one year locally; set a calendar reminder a week before). It is shown once: paste it into `.env` as `ANTHROPIC_API_KEY=…` (never into a chat, an issue or a commit), with `ANTHROPIC_MODEL_ID=claude-haiku-5-5`. Then `pnpm config:check` and `pnpm secrets:gitleaks` (the key gets a private gitleaks rule). Turn the AI on with `SUGGESTER=anthropic`, or leave `off` until you want it.
   - Check the key without spending anything: the Models API (`GET https://api.anthropic.com/v1/models/claude-haiku-5-5`) answers 200 for a working key and costs no tokens. Done during the `feature-anthropic-api` setup (2026-12-01).
   - Identity federation (short-lived tokens instead of a key) doesn't work from a laptop, which has no cloud identity; it was weighed for the sync Lambda in Stage 9a and not used (owner decision D3, ADR-0029).
   - **AWS** (Stage 9a): a second key, `budget-helper-prod`, in the same workspace and with the same expiry rules, goes only into `.env.aws` (DEPLOY), from where `pnpm ssm:put` stores it for the sync Lambda. Created by the owner on 2026-12-02. When either key is close to expiry, replace only that one.
5. **Data handling**: confirm Anthropic's current terms (no training on API inputs and outputs; how long they are kept) and note here the date you checked, with the source and the exact wording. Every request asks for US-only processing (`inference_geo: us`, owner decision D4).

   **Last checked: 2026-12-01** (by the owner).

   [Commercial Terms of Service → B. Customer Content](https://www.anthropic.com/legal/commercial-terms):
   > As between the parties and to the extent permitted by applicable law, Anthropic agrees that Customer (a) retains all rights to its Inputs, and (b) owns its Outputs. Anthropic disclaims any rights it receives to the Customer Content under these Terms. Subject to Customer's compliance with these Terms, Anthropic hereby assigns to Customer its right, title and interest (if any) in and to Outputs. Anthropic may not train models on Customer Content from Services. "Inputs" means submissions to the Services by Customer or its Users and "Outputs" means responses generated by the Services to Inputs (Inputs and Outputs together are "Customer Content").

   [Privacy Center → How long do you store my organization's data?](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data), "Standard Retention Timeframe":
   > For Anthropic API users, we automatically delete inputs and outputs on our backend within 30 days of receipt or generation, except:
   >
   > When you use a service with longer retention under your control (e.g. Files API)
   >
   > When you and we have agreed otherwise (e.g. zero data retention agreement)
   >
   > If we need to retain them for longer to enforce our Usage Policy (UP)
   >
   > In compliance with the law

   The app uses no service with longer retention (no Files API). Earlier, on Bedrock, the equivalent check was against the Amazon Bedrock FAQs (2026-11-23; see this file's history).

## 5. Local secrets and private rules
Requires gitleaks on PATH (`brew install gitleaks`; see LOCAL_DEV prerequisites).
```bash
cp .env.example .env        # fill in every value
pnpm config:check           # every key should be `set` (or `unset (optional)`)
pnpm secrets:gitleaks       # writes .gitleaks.private.toml from .env
pnpm hooks:install          # lefthook pre-commit + commit-msg
```
In GitHub: add a repo secret `PRIVATE_TERMS` so CI can run the same private scan. One term per line:
- `name: <full name>` for the partner and the owner (each name in it is also matched on its own as a whole word, case-insensitive and accent-aware). This already covers a `PARTNER_REVIEW_LABEL` like `Ask <her name>` and a `PARTNER_TAB_LABEL` like `<her name> spending`; if a label uses a nickname or spelling not listed here, add it as its own `name:` line;
- `name: <name>` for each person in `MFA_MONEY_OWES_HEADERS` (the MFA money tab's owes headers, issue #40) not already listed, as the headers spell them; names of one or two letters can't be matched usefully and are left out (the local rules leave them out too). Each whole header as an exact value too;
- each card last-4 (4 digits);
- everything else as an exact value (case-insensitive): the partner tab title, the private site name (`APP_NAME`, issue #46), each private email, each spreadsheet ID, the app's domain from Stage 9b (two lines: the hostname `budget.<your-domain>` and the domain `<your-domain>` itself; the local rule from `WEB_DOMAIN` makes both, but CI only has this list), and optionally the credentials (refresh token, client secrets, JWT secret, Anthropic API key).

Lines starting with `#` are ignored. CI **fails** on pushes and same-repo PRs if the secret is missing or empty; fork and Dependabot PRs (which can't read secrets) scan with the default rules and a warning.

## 6. Users and rules
```bash
pnpm users:add you@example.com --perms read,write,admin,site_name   # site_name: sees the private site name (APP_NAME)
pnpm rules:set ./my-rules.md     # my-rules.md is gitignored; rules live in the DB
pnpm rules:show                  # the active version (--text prints it)
```
`my-rules.md` is plain English for the AI: how you write descriptions, which category to use when, and period rules (e.g. groceries → the store name; subway → the week as `11/17-11/23`). The AI already sees your categories and recent rows, so write the rules those don't show. Refer to the partner as "partner". The text is sent with every AI request.

## 7. Domain and deploy pipeline (Stage 9b)
Once the app runs on AWS (DEPLOY "First deploy"):
1. **Domain**: buy one at Porkbun (any name; keep Porkbun's free WHOIS privacy on and its DNS). The app lives at `budget.<your-domain>`. Setting it up is DEPLOY "Custom domain".
2. **GitHub Actions**: the repository's secrets `AWS_DEPLOY_ROLE_ARN`, `ALARM_EMAIL` and `WEB_DOMAIN` (repository secrets: on GitHub Free a private repository has no environments) and the AWS role they point to: DEPLOY "Pipeline". After that, every release is DEPLOY "Releasing".
