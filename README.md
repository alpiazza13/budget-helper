# Budget Helper

Reads purchase and payment notification emails from a dedicated Gmail inbox, turns them into **suggested rows** for a Google Sheets budget, and lets you approve, edit or reject each one in a small web app. Approved rows are written to the sheet and the source email is labeled `processed` or trashed (`GMAIL_RESOLVE_ACTION`).

- Deterministic parsers extract the facts (amount, date, card, merchant); an LLM (Claude, through Anthropic's API) fills in the judgment fields (description, category).
- Runs locally first; hosts on AWS serverless for roughly $0–2/month.
- Sign-in with Google; only allowlisted users can see anything.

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
