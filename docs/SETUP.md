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

**Optional: keep budget mail out of Spam.** Sync never reads the Spam folder, so an alert Gmail misfiles there would never reach the app (owner decision Q-C, Stage 7b: no code change). The inbox exists only for budget mail, so in Gmail (signed in as the budget inbox) you can tell it never to use Spam: Settings → **Filters and Blocked Addresses** → **Create a new filter** → in **From** type `*` (any sender) → **Create filter** → tick **Never send it to Spam** → **Create filter**. Real spam then shows up in the app (Needs attention) and you dismiss it. (Not verified when written: if Gmail refuses `*`, use `@` instead, and check the filter is listed afterwards.)

## 4. AWS account
1. Create an AWS account (or reuse one). Turn on MFA for root. Create an admin **IAM Identity Center** user for yourself; this isn't a classic IAM user with access keys, so no permanent secret sits on disk:
   1. IAM Identity Center → choose the region you use for `AWS_REGION` → **Enable** (organization instance).
   2. **Users → Add user** (yourself); accept the email invite, set a password and MFA.
   3. **Permission sets → Create** → predefined `AdministratorAccess`.
   4. **AWS accounts** → your account → **Assign users or groups** → your user with that permission set.
   5. Dashboard → copy the **AWS access portal URL** (the IPv4-only one, `https://d-…awsapps.com/start`).
2. Configure the CLI profile `budget-helper`: `aws configure sso --profile budget-helper` (session name `budget-helper`, the portal URL, the Identity Center region, the account and `AdministratorAccess`, default region = `AWS_REGION`, output `json`). Set `AWS_PROFILE=budget-helper` in `.env`. Sessions expire after some hours: `aws sso login --profile budget-helper` renews them.
3. **Bedrock**: in `BEDROCK_REGION`, open Bedrock → Model catalog → **Claude Haiku 5.5** and request access (Anthropic's short use-case form). New or little-used accounts may get *"Your account is not authorized to perform this action"*: open a free **Account and billing** support case asking for Anthropic model access on Bedrock (state the region, the model and the use case); AWS answers within a few business days. Set `BEDROCK_MODEL_ID=us.anthropic.claude-haiku-5-5` (US-only inference profile; ADR-0019). If the first real call reports the model ID as unknown (`http_400`/`http_404`), try the bare `anthropic.claude-haiku-5-5`.
   Confirm the current Bedrock data-privacy statement (no training on, or sharing of, prompts and completions) and note the date you checked here, with the source and the exact wording.

   **Last checked: 2026-11-23** (by the owner), [Amazon Bedrock FAQs → Security](https://aws.amazon.com/bedrock/faqs/#security--banojj):
   > **Will AWS and third-party model providers use customer inputs to or outputs from Amazon Bedrock to train Amazon Nova, Amazon Titan or any third-party models?**
   >
   > No, AWS and the third-party model providers will not use any inputs to or outputs from Amazon Bedrock to train Amazon Nova, Amazon Titan, or any third-party models.
   >
   > **Are user inputs and model outputs made available to third-party model providers?**
   >
   > No. Users' inputs and model outputs are not shared with any model providers.
4. **Billing guardrail**: create an AWS Budget of $5/month with an email alert now. Don't wait for Stage 9.
5. **Bedrock kill switch** (optional, recommended): when the budget is exceeded, AWS denies the role that Bedrock calls use, so AI spending stops on its own, without anyone acting. The code's own limits (100 AI calls per sync run, 100 per day; DESIGN §12) limit the rate; this limits the total. Billing data lags by some hours, so it fires a little after the threshold is crossed. Replace `<ACCOUNT_ID>` (12 digits, top right of the console) and `<AWS_REGION>`; never commit them.
   1. **Role for Bedrock calls.** IAM → Roles → Create role → *Custom trust policy*:
      ```json
      { "Version": "2012-10-17", "Statement": [{ "Effect": "Allow",
          "Principal": { "AWS": "arn:aws:iam::<ACCOUNT_ID>:root" }, "Action": "sts:AssumeRole",
          "Condition": { "ArnLike": { "aws:PrincipalArn":
            "arn:aws:iam::<ACCOUNT_ID>:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_AdministratorAccess_*" } } }] }
      ```
      Add no permissions on that screen; name it `budget-helper-bedrock`. Then, on the role → *Add permissions* → *Create inline policy* (JSON), named `bedrock-invoke`:
      ```json
      { "Version": "2012-10-17", "Statement": [{ "Effect": "Allow",
          "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock-mantle:*"], "Resource": "*" }] }
      ```
      The console may warn that it doesn't recognize `bedrock-mantle` (the endpoint the SDK uses signs requests as that service; ADR-0019). Save anyway: the first real call shows whether the role is enough.
   2. **Profile.** Add to `~/.aws/config`:
      ```ini
      [profile budget-helper-bedrock]
      role_arn = arn:aws:iam::<ACCOUNT_ID>:role/budget-helper-bedrock
      source_profile = budget-helper
      region = <AWS_REGION>
      ```
      Check: `aws sts get-caller-identity --profile budget-helper-bedrock` prints an `assumed-role/budget-helper-bedrock/…` ARN. Then set `BEDROCK_AWS_PROFILE=budget-helper-bedrock` in `.env`: only Bedrock calls use it, everything else keeps `AWS_PROFILE`.
   3. **Deny policy.** IAM → Policies → Create policy (JSON), named `budget-helper-bedrock-kill-switch`:
      ```json
      { "Version": "2012-10-17", "Statement": [{ "Effect": "Deny", "Action": "*", "Resource": "*" }] }
      ```
      Don't attach it to anything yourself: the budget action does that.
   4. **Service role for AWS Budgets.** IAM → Roles → Create role → *AWS service* → **Budgets** → attach the AWS-managed policy `AWSBudgetsActionsWithAWSResourceControlAccess` → name it `budget-helper-budgets-actions`.
   5. **Budget action.** Billing and Cost Management → Budgets → your $5 budget → *Actions* → add an action:
      - threshold: 100% of the budgeted amount, actual cost;
      - action type: *IAM policy* → `budget-helper-bedrock-kill-switch` → apply to the role `budget-helper-bedrock`;
      - IAM role for the action: `budget-helper-budgets-actions`;
      - run automatically: **Yes**; notify your usual email.

   When it fires, every Bedrock call fails with `http_403`: card and Venmo suggestions get placeholders, unparsed emails wait in Needs attention. To undo it after checking the bill: Budgets → your budget → *Action history* → reverse the action (RUNBOOK).

## 5. Local secrets and private rules
Requires gitleaks on PATH (`brew install gitleaks`; see LOCAL_DEV prerequisites).
```bash
cp .env.example .env        # fill in every value
pnpm config:check           # every key should be `set` (or `unset (optional)`)
pnpm secrets:gitleaks       # writes .gitleaks.private.toml from .env
pnpm hooks:install          # lefthook pre-commit + commit-msg
```
In GitHub: add a repo secret `PRIVATE_TERMS` so CI can run the same private scan. One term per line:
- `name: <full name>` for the partner and the owner (each name in it is also matched on its own, accent-aware);
- each card last-4 (4 digits);
- everything else as an exact value: the partner tab title, each private email, each spreadsheet ID, and optionally the credentials (refresh token, client secrets, JWT secret).

Lines starting with `#` are ignored. CI **fails** on pushes and same-repo PRs if the secret is missing or empty; fork and Dependabot PRs (which can't read secrets) scan with the default rules and a warning.

## 6. Users and rules
```bash
pnpm users:add you@example.com --perms read,write,admin
pnpm rules:set ./my-rules.md     # my-rules.md is gitignored; rules live in the DB
pnpm rules:show                  # the active version (--text prints it)
```
`my-rules.md` is plain English for the AI: how you write descriptions, which category to use when, and period rules (e.g. groceries → the store name; subway → the week as `11/17-11/23`). The AI already sees your categories and recent rows, so write the rules those don't show. Refer to the partner as "partner". The text is sent with every AI request.
