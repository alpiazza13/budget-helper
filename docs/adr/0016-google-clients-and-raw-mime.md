# ADR-0016: Official Google clients behind a value-free error wrapper; Gmail messages fetched raw and decoded like the fixtures

- Status: accepted
- Date: 2026-11-22

## Context
Stage 4 builds the Gmail and Sheets adapters. Two choices shape them:

1. **How to call Google.** The Stage 2 scripts call Gmail with plain `fetch`. The official clients (`@googleapis/*` + `google-auth-library`) handle service-account auth, token refresh and retries, but their errors (`GaxiosError`) carry Google's error message (which often quotes the range, i.e. the tab title; the partner's is private) and the request config (the row being written). Logging such an error would break CLAUDE.md rule 8.
2. **How to decode a message.** The parsers' golden fixtures were decoded from raw RFC 822 by `postal-mime` (ADR-0014). Gmail's `format=full` returns a pre-split part tree that we would decode with our own code, a second decoder that the golden tests never exercise. Two decoders can disagree on which part is "the HTML" in nested multiparts, or on charsets (`CAFÉ` vs `CAFÃ‰`).

## Decision
- Use the **per-API official clients**: `@googleapis/gmail`, `@googleapis/sheets`, `google-auth-library` (not the monolithic `googleapis`). Versions are pinned to releases at least two weeks old; fresh transitive releases are pinned with pnpm `overrides`.
- Every Google call goes through `callGoogle` (`packages/adapters/src/google/errors.ts`), which rethrows any failure as `GoogleApiError { api, operation, status, reason, tabKey?, detail? }`. `reason` is only a short code: an upper-case status or network code (`PERMISSION_DENIED`, `ECONNRESET`) or one of the RFC 6749 OAuth errors (`invalid_grant`). `detail` is Google's structured cause (`ErrorInfo.reason`, e.g. `RATE_LIMIT_EXCEEDED`, `SERVICE_DISABLED`), through the same filter; its metadata is dropped. Sheets errors name the tab by **key** (`readHeader(partner_spending)`), so "which tab is misconfigured" is answerable without the title. The original error is dropped, with no `cause`, so neither Google's message nor the request can reach a log. Tests assert that tab titles and messages don't survive.
- Fetch messages with **`messages.get(format=raw)`** and decode them with **`postal-mime`**, using the same version (pnpm catalog) and header formatting as `pnpm fixtures:scrub`. A test in `scripts/lib/scrub-eml.test.ts` checks that the two produce identical output for a message with nothing to scrub.
- Unit tests run the real client libraries over a fake `fetch` (`fetchImplementation`) serving synthetic responses in Google's documented shapes, so request building (URLs, query parameters, bodies) is tested too. Live tests (`pnpm test:live`) cover the real APIs.

## Alternatives considered
- **Plain `fetch` clients**: no dependencies and full control over errors, but we would own JWT signing, token caching and retries. The owner preferred the official clients, and the wrapper gives the same error safety.
- **Monolithic `googleapis`**: one package for every Google API; far larger install and Lambda bundle.
- **`format=full`** plus our own part walker: one less dependency in adapters, but a second, untested decoder.

## Consequences
- Production parsers see mail exactly as their golden tests do. A `postal-mime` upgrade changes both at once and must be checked against the fixtures.
- The Lambda bundle grows by a few MB (Stage 9 bundling); cold starts may be slightly slower, which doesn't matter for a 15-minute sync.
- Code must never call a Google client outside `callGoogle` (live tests included), or log a raw client error.
- **Never set `GOOGLE_SDK_NODE_LOGGING`** (locally or in the Lambda environment): it makes the client libraries log requests and responses (URLs with tab titles, rows, message content) themselves, which `callGoogle` can't stop.
- `format=raw` downloads the whole message, attachments included; budget alerts are small.
