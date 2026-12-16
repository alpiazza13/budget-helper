# Budget Helper

Reads purchase and payment notification emails from a dedicated Gmail inbox, turns them into **suggested rows** for a Google Sheets budget, and lets you approve, edit or reject each one in a small web app. Approved rows are written to the sheet and the source email is labeled `processed` or trashed (`GMAIL_RESOLVE_ACTION`).

- Deterministic parsers extract the facts (amount, date, card, merchant); an LLM (Claude, through Anthropic's API) fills in the judgment fields (description, category).
- Runs locally first; hosts on AWS serverless for roughly $0–2/month.
- Sign-in with Google; only allowlisted users can see anything.

## Tech stack

The whole stack in one place. Versions are in the `package.json` files; how the pieces fit together is in [ARCHITECTURE](docs/ARCHITECTURE.md).

| Area | Tools |
|---|---|
| Language and repo | TypeScript (strict), Node 24, pnpm workspaces (monorepo), tsx, esbuild |
| Web app | React, Vite, Tailwind CSS, shadcn/ui on Radix, TanStack Query, React Router, openapi-fetch, sonner, lucide-react |
| API | Hono with `@hono/zod-openapi` (OpenAPI 3.1, Swagger UI) and a generated TypeScript client (openapi-typescript); jose for the session JWT |
| Validation | Zod at every boundary: HTTP, DynamoDB, config, AI output, Sheets reads |
| Parsing, dates and IDs | postal-mime (MIME parsing), `@date-fns/tz` (New York dates), ulid |
| AI | Anthropic API (Claude Haiku 5.5, structured outputs) through `@anthropic-ai/sdk` |
| Google | Gmail API (OAuth refresh token), Sheets API (service account), Google OIDC sign-in (authorization code with PKCE) |
| Data | DynamoDB (on-demand; conditional writes for optimistic concurrency, lease locks and atomic counters; transactions), S3 (raw emails) |
| Hosting (AWS, defined in CDK) | Lambda (API and sync worker), API Gateway HTTP API, CloudFront, S3, DynamoDB, EventBridge Scheduler, SSM Parameter Store, ACM, CloudWatch alarms with SNS, IAM |
| CI/CD | GitHub Actions: CI on every PR; deploys started by hand, with AWS credentials from GitHub OIDC (no stored keys) |
| Testing | Vitest, Testing Library, MSW, jsdom, Playwright (end-to-end tests and the screenshots) |
| Code quality and secrets | ESLint (typescript-eslint), Prettier, lefthook and lint-staged (git hooks), gitleaks (public and generated private rules) |
| Local development | Docker Compose (DynamoDB Local), git worktrees for parallel sessions |
| AI-assisted development | Claude Code with project skills (`/implement`, `/ask`), a reviewer subagent, and architecture decision records ([docs/adr/](docs/adr/)) |

## Screenshots

Made-up demo data (`pnpm screenshots`, see [LOCAL_DEV](docs/LOCAL_DEV.md#screenshots)).

**Inbox:** each suggested row next to the email it came from.
![The inbox with a card purchase open next to its bank alert](docs/screenshots/02-inbox.png)

<details>
<summary>More screens: editing, splitting, reimbursements, Needs attention, History, sign-in</summary>

**Editing:** change any field; Approve becomes "Approve with changes".
![Editing a suggestion's description and price](docs/screenshots/03-edit.png)

**Splitting:** one purchase as rows on several tabs, with the total checked against the email.
![A purchase split across the Spending and Partner spending tabs](docs/screenshots/04-split.png)

**Reimbursements:** a Venmo payment back lowers the price of the row it pays for; the likeliest rows are offered.
![Picking the original row for a Venmo reimbursement](docs/screenshots/05-reimbursement.png)

**Needs attention:** emails no parser recognized, shown in a sandboxed viewer, to add to the budget or dismiss.
![An unrecognized receipt in Needs attention](docs/screenshots/06-needs-attention.png)

**History:** what was published or rejected, by whom, and what was changed before approving.
![A published suggestion with its change log](docs/screenshots/07-history.png)

**Sign-in:** Google, allowlisted accounts only.
![The sign-in page](docs/screenshots/01-sign-in.png)

</details>

## Quickstart (local)

Prerequisites: Node 24 (see `.nvmrc`; e.g. `brew install fnm && fnm install`), pnpm via corepack (`corepack enable`), gitleaks (`brew install gitleaks`), Docker, a Google Cloud project, an Anthropic API key (or `SUGGESTER=off` to run without AI), and an AWS account (for Stage 9). One-time setup is in [docs/SETUP.md](docs/SETUP.md); toolchain details in [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md).

```bash
pnpm install
pnpm hooks:install            # git hooks: gitleaks + formatting on every commit
cp .env.example .env          # fill in values (see docs/SETUP.md)
pnpm config:check             # set / missing / invalid per key (never prints values)
pnpm secrets:gitleaks         # generate private gitleaks rules from .env
docker compose up -d          # DynamoDB Local
pnpm db:create-tables
pnpm users:add you@example.com --perms read,write,admin
pnpm dev                      # api on :8787, web on :5173
pnpm sync                     # pull new emails → suggestions
```

Open http://localhost:5173 and sign in.

## Docs

| Doc | What's in it |
|---|---|
| [docs/DESIGN.md](docs/DESIGN.md) | Requirements, scope, behavior, security, cost, open questions |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, repo layout, data model, API, flows, testing |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | Staged build plan |
| [docs/SETUP.md](docs/SETUP.md) | One-time Google Cloud, AWS, and spreadsheet setup |
| [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md) | Day-to-day local development |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Deploying to AWS |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Fixing things when they break |
| [docs/PARSERS.md](docs/PARSERS.md) | How email parsing works and how to add a sender |
| [docs/case-studies/](docs/case-studies/README.md) | Decisions the owner pushed back on or reshaped while building the app with Claude Code |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [CLAUDE.md](CLAUDE.md) | Rules for AI coding assistants working in this repo |

## Privacy

This repo must never contain the partner's name, the partner tab title, card digits, account email addresses, or the spreadsheet ID. Those live only in `.env` / SSM. A pre-commit gitleaks hook and CI enforce this. See [ADR-0009](docs/adr/0009-private-values-outside-git.md).
