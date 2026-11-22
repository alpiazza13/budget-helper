# One-time setup

Everything here is done once per environment. Record anything non-obvious you discover back into this file.

## 1. Spreadsheets
1. In Google Sheets, **File → Make a copy** of the real Budget spreadsheet → name it `Budget (dev)`. Local development only ever points at this copy.
2. Note both spreadsheet IDs (the long ID in the URL). The dev ID goes in `.env` as `BUDGET_SPREADSHEET_ID`; the real ID goes only into SSM at deploy time.

## 2. Google Cloud project
1. Create a project (e.g. `budget-helper`) at console.cloud.google.com.
2. **Enable APIs**: Gmail API, Google Sheets API.
3. **OAuth consent screen**: External, app name "Budget Helper", your email as support/developer contact. Scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/gmail.modify`.
4. **Test users** (while the app is in *Testing*): Audience → Test users → add the **budget inbox** address. Only listed accounts can approve the app, and the inbox is the account that grants Gmail access (it gives the inbox no access to the app or the Cloud project).
5. **Publishing status**: Google OAuth apps left in *Testing* issue refresh tokens that expire after about 7 days, which would break sync weekly. For a personal app, move it to *In production* and accept the "unverified app" warning when you authorize. `gmail.modify` is a restricted scope; check Google's current policy for personal/unverified use at setup time and record what you found here.
6. **OAuth clients**:
   - `budget-helper-login`: type *Web application*. Authorized redirect URIs: `http://localhost:5173/api/auth/google/callback` (plus the production URL in Stage 9). → `LOGIN_OAUTH_CLIENT_ID/SECRET`.
   - `budget-helper-gmail`: type *Desktop app* (used only by the loopback authorize script). → `GMAIL_OAUTH_CLIENT_ID/SECRET`.
7. **Service account** for Sheets: IAM → Service accounts → create `budget-sheets`. Create a JSON key → save as `secrets/sheets-sa.json` (gitignored). Share **only** `Budget (dev)` (and later the real Budget) with the service account's email as **Editor**.

## 3. Gmail refresh token (budget inbox)
```bash
pnpm gmail:authorize
```
Needs `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET` and `GMAIL_ACCOUNT` in `.env`. A browser opens. Sign in **as the budget inbox account** (not your personal one); Google warns "Google hasn't verified this app" → **Continue**, then approve `gmail.modify`. The script writes the refresh token straight into `.env` as `GMAIL_REFRESH_TOKEN` (it is never printed; `--print` prints it instead) and refuses to save a token for any account other than `GMAIL_ACCOUNT`. Then run `pnpm config:check` and `pnpm secrets:gitleaks`. While the app is in *Testing* the token expires after about 7 days: fine for capturing fixtures, not for sync. Redo this if you see `invalid_grant` (see RUNBOOK).

## 4. AWS account
1. Create an AWS account (or reuse one). Turn on MFA for root; create an admin IAM Identity Center user for yourself.
2. Configure the CLI profile `budget-helper` (`aws configure sso`).
3. **Bedrock**: in `BEDROCK_REGION`, open Bedrock → Model access → enable a Claude Haiku-class model. Put its model or inference-profile ID in `BEDROCK_MODEL_ID`. Confirm the current Bedrock data-privacy statement (no training on inputs) and note the date you checked here.
4. **Billing guardrail**: create an AWS Budget of $5/month with an email alert now. Don't wait for Stage 9.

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
```
