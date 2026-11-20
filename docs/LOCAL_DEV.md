# Local development

## Daily loop
```bash
docker compose up -d        # DynamoDB Local on :8000 (add --profile admin for dynamodb-admin on :8001)
pnpm dev                    # api (:8787, watch) + web (:5173, HMR); web proxies /api → api
pnpm sync                   # one sync run; prints a summary
pnpm sync:watch             # sync every 15 min in the foreground
```

## Safety defaults (keep them)
- `BUDGET_SPREADSHEET_ID` = **dev copy**.
- `GMAIL_TRASH_ENABLED=false`: the app logs `would trash <messageId>` instead.
- `SUGGESTER=fake` when you're offline or don't want Bedrock charges; suggestions are deterministic placeholders.

## Useful commands
| Command                                                   | What it does                                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck` / `pnpm lint` / `pnpm test`              | the gate every change must pass                                                                                         |
| `pnpm test:watch`                                         | Vitest watch mode                                                                                                       |
| `pnpm config:check`                                       | report which config keys are set / missing / invalid, without printing values. Run this first for any config problem \| |
| `pnpm e2e`                                                | Playwright against the local stack with fake Google/Bedrock adapters                                                    |
| `pnpm db:create-tables`                                   | create DynamoDB Local tables from the shared definitions                                                                |
| `pnpm db:reset`                                           | drop + recreate local tables (destroys local data)                                                                      |
| `pnpm migrate`                                            | run pending data migrations                                                                                             |
| `pnpm users:add/list/remove`                              | manage the allowlist                                                                                                    |
| `pnpm rules:set <file>` / `pnpm rules:show`               | manage parsing rules                                                                                                    |
| `pnpm sync:init --from-now`                               | set the Gmail cursor to "now" (skip existing mail)                                                                      |
| `pnpm fixtures:capture --query "<gmail query>" --limit 5` | pull raw samples into gitignored `fixtures-raw/`                                                                        |
| `pnpm fixtures:scrub`                                     | scrub `fixtures-raw/` → committed fixtures (review the diff!)                                                           |
| `pnpm gen:openapi`                                        | regenerate `openapi.json` + client types                                                                                |
| `pnpm eval`                                               | run the AI suggester over fixtures/history and report agreement (costs Bedrock tokens)                                  |
| `pnpm secrets:gitleaks`                                   | regenerate private gitleaks rules after changing `.env`                                                                 |

## Signing in locally
Use the real Google login (the web OAuth client has the localhost redirect URI). Your email must be in the Users table (`pnpm users:add`). Swagger UI for the API is at http://localhost:5173/api/docs.

## Running against the real sheet (after cut-over)
Only after Stage 8 sign-off: set `BUDGET_SPREADSHEET_ID` to the real ID and `GMAIL_TRASH_ENABLED=true` in a separate `.env.prod-local`, and run with `pnpm dev --env .env.prod-local`. Don't make this your default `.env`.
