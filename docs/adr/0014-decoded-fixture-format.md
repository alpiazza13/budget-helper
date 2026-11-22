# ADR-0014: Parser fixtures are decoded, scrubbed folders, not raw `.eml`

- Status: accepted
- Date: 2026-11-21

## Context
Parser golden tests run on real emails, scrubbed of private values and committed to git (in practice forever: history is never rewritten). PARSERS.md originally planned raw `.eml` files. Raw MIME bodies are usually quoted-printable or base64: a name split by a soft line break, or base64-encoded, is invisible to a find-and-replace scrubber and to a human reviewer. The app's real parser input is also not `.eml`: the Gmail adapter returns decoded headers and bodies.

## Decision
A fixture is a folder `packages/domain/test/fixtures/<parser-id>/<case>/` with `headers.json` (decoded From/To/Subject/Date + `internalDate`), `body.html` and/or `body.txt` (decoded), and `expected.json`. `pnpm fixtures:scrub` decodes the captured `.eml` (with `postal-mime`) **before** scrubbing, drops every other header, and refuses output in which a private value survives. Fixtures are excluded from Prettier so they stay byte-for-byte as scrubbed. The golden test loads them with Vite's `import.meta.glob`, since the domain package does no file I/O.

## Alternatives considered
- Raw `.eml` (the original plan): unreviewable encoded bodies; scrubbing them reliably means decoding anyway; domain tests would need a MIME parser.
- Gmail API `format=full` JSON: base64url bodies, equally unreviewable.

## Consequences
- Reviewers can open `body.html` in a browser and read exactly what is committed.
- Tests don't exercise MIME decoding; the Gmail adapter's decoding is tested separately (Stage 4).
- Re-scrubbing writes Gmail-ID folders, which are then renamed to case names by hand.
