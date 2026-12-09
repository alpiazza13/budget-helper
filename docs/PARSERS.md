# Email parsing

## How a message is handled
1. **Ingest** (sync): every message in the budget inbox is stored, except Spam, Trash, drafts and mail the inbox sent ([ADR-0018](adr/0018-store-every-inbox-email.md)). There is no sender filter: whatever no parser handles (step 4) gets the AI fallback on its redacted text (DESIGN §12; account-security mail excepted): a `fallback` suggestion if it is budget-related, otherwise it stays `unparsed` and shows under "Needs attention". A known sender whose email its parser can't read (`unparsed` with a `parserId`) gets AI description and category only, never an amount or date. A message whose unwrapping throws (a bug) is stored as `unparsed` too. `INGEST_SENDERS` lists the known alert senders; it no longer filters anything, and the fixture scrubber keeps their domains (step 2 under Adding or fixing a parser).
2. **Unwrap forwards** (`unwrapForwarded`, `packages/domain/src/parsers/forwarded.ts`): if the body contains a Gmail (`---------- Forwarded message ---------`) or Apple Mail (`Begin forwarded message:`) block, the inner `From`, `Subject`, `Date` and the body after the block are extracted. Header values wrapped onto the next line (long Venmo subjects) are joined. The envelope sender is kept separately, because it decides Venmo account ownership. The result is a `MessageView`.
3. **Parser selection**: the first parser in the registry (`buildParserRegistry`) whose `matches(view)` is true.
4. **Parse** → a `ParseResult` (`packages/contracts/src/events.ts`):
   - `events`: one or more `ParsedEvent`s (`card_purchase`, `venmo_payment`, `calcio_log`);
   - `ignored`: recognized but never a suggestion (`venmo_request`, `venmo_statement`) → disposition `ignored`;
   - `unparsed`: a reason **code** (`no_parser`, `unrecognized_format`, `invalid_amount`, `invalid_date`, `parser_error`), never email content → disposition `unparsed`.

   `parseMessage` never throws: a parser (or matcher) that throws, or returns an event that fails the zod schema, gives `unparsed: parser_error`.

Routing (card → tab/Method, Venmo owner, counterparty class) and the Venmo dedupe key are separate pure functions in `packages/domain/src/routing.ts` and `dedupe.ts` (DESIGN §7–8); parsers don't read config.

## Parser contract
```ts
interface EmailParser {
  id: string;                                   // e.g. 'wellsfargo-card'
  matches(view: MessageView): boolean;          // sender/subject only
  parse(view: MessageView): ParserOutput;       // events | ignored(reason) | unparsed(reason); the registry adds parserId
}
```
`MessageView` has the original sender (`from`, lowercased address), `subject`, plain `text` (the text part, or the HTML rendered as text), `html`, the envelope sender and its `To:` addresses (`envelopeTo`, lowercased), `forwarded`, and `originalDate` (the forwarded header's date). The calcio parser needs `SELF_EMAILS` and `CALCIO_SUBJECT_REGEX`, passed in as a `ParserContext`.

## Current parsers
| id | Matches | Extracts | Notes |
|---|---|---|---|
| `target-card-forwarded` | sender (or a manual forward's inner sender) `TargetCard.Services@…target.com`, subject contains "Target Circle Card transaction" | amount + merchant (`A transaction of $X at MERCHANT has been approved`), last 4 (`ending in NNNN`) | Owner's card (routes via `target:*`). Alerts now arrive auto-forwarded (issue #13); the name dates from manual forwards. The body has no date: the date is the original alert's send date in New York (a manual forward's header, or the receive time of an auto-forward, which is the same moment). |
| `wellsfargo-card` | from `alerts@notify.wellsfargo.com`, subject starts "You made a purchase" | amount (`You made a purchase of $X`), last 4 (`credit card ...NNNN`), merchant (`Merchant:` line, trailing ` in <city or phone>, ST, USA` stripped), date (`Date: MM/DD/YYYY`) | One purchase per message. Same-subject alerts share a thread. |
| `bofa-card` | from `onlinebanking@ealerts.bankofamerica.com`, subject starts "Credit card transaction exceeds" | label/value pairs on separate lines: `Amount:` `$X`, `Date:` `November 17, 2026`, `Where:` merchant (trailing ` -` trimmed); last 4 (`ending in NNNN`) | Partner's card (routes via `bofa:*`). |
| `venmo` | from `venmo@venmo.com` (direct or forwarded) | from the subject: `You paid {name} ${amt}` → paid; `{name} paid you ${amt}` and `{name} paid ${amt} to your Venmo account…` → received; `{name} requests ${amt}` → **ignored**; `Your {Month} {Year} transaction history` → **ignored**. Note: lines between the body's amount block and "See transaction" (no end marker, or over 300 characters → `unrecognized_format`, so the footer never becomes the note). | The body amount must equal the subject amount, or `invalid_amount`. **Date** = the New York date the notification was sent (forward: the original's), not Venmo's "Date" line, which can be a day behind New York for late-evening payments. Envelope recorded for owner routing: forwarded by (address), or direct with its `To:` addresses (a direct copy is a Gmail auto-forward; DESIGN §7). |
| `calcio-update` | from self, not a forward, subject matches `CALCIO_SUBJECT_REGEX` | raw text + send time + New York send date | Date, duration, team and the lead-in quote extracted by the AI from the redacted text; code cuts the notes from the original and checks the date and duration (DESIGN §9, Stage 5c). Eval expectations: `extraction.expected.json` next to the fixture. |

Amounts must have exactly two decimals (`$12.50`); anything else is `invalid_amount`. A forward (Target, Venmo) whose original date can't be read from the forwarded header, or whose date line names a non-Eastern time zone, is `invalid_date`: the receive time would be the forward's date.

## Fixtures ([ADR-0014](adr/0014-decoded-fixture-format.md))
Each fixture is a folder `packages/domain/test/fixtures/<parser-id>/<case-name>/`:
- `headers.json`: `{ id, internalDate, from, to?, subject, date? }`, decoded header values (the `DecodedMessage` fields without bodies);
- `body.html` and/or `body.txt`: the decoded bodies;
- `expected.json`: the `ParseResult` the golden test (`parsers/golden.test.ts`) expects. A fixture without one fails the test.
- `enrichment.expected.json` (only for fixtures whose event the AI is asked about: routed card purchases, and Venmo payments where the owner or partner is the payer): the Description, Category and Period the owner would have written, for `pnpm eval` (ARCHITECTURE §10). `_hint` summarizes the email; empty fields mean "not filled in yet" (eval skips them). The golden test ignores it, `pnpm fixtures:scrub` leaves it alone, and `scripts/lib/eval.test.ts` checks each one is valid. No names in the values.

Fixtures are excluded from Prettier (`.prettierignore`): they must stay byte-for-byte as scrubbed.

## Adding or fixing a parser
1. **Capture** samples (read-only; searches include Trash, where processed alerts end up):
   `pnpm fixtures:capture --into <parser-id> --query 'from:sender@example.com subject:"…"' --limit 5`
   → `fixtures-raw/<parser-id>/<gmail-id>.eml` + `.json` (gitignored). A query starting with `-` must be written `--query="-from:…"`. Needs `GMAIL_REFRESH_TOKEN` (`pnpm gmail:authorize`, SETUP §3). A `.eml` downloaded by hand from Gmail (⋮ → *Download message*) into `fixtures-raw/<parser-id>/` works too.
2. **Scrub**: `pnpm fixtures:scrub` → `packages/domain/test/fixtures/<parser-id>/<case-name>/` (or `<gmail-id>/` until the message is named, step 3). It decodes MIME first (so nothing hides in encoded text), keeps only From/To/Subject/Date, and replaces:
   - owner/partner names (full, each part, accent-insensitive) → `First Last` / `Partner Name`; greeting names (`Hello NAME,`, up to three words) → `Customer`;
   - owner addresses → `you@example.com`, the inbox → `budget-inbox@example.com`, other addresses → `someone@example.com`, and the display name in front of a replaced address too (bank/Venmo/Target sender domains are kept; webmail domains never are);
   - `CARD_ROUTES` last-4s → `1111`, `2222`, … (in route-key order); other masked cards (`...NNNN`, `ending (in) NNNN`, `card #NNNN`, `acct xNNNN`, …) → `9999`. Cards routed by a wildcard (`bofa:*`) have no digits in `.env`: if an alert writes them some other way, add them to `scrub-terms.txt`;
   - URLs (also `www.…` and `venmo.com/…` without a scheme) → `https://scrubbed.example/`; payment-app `@usernames` → `@venmo-user`; transaction IDs, UUIDs and runs of 8+ digits → zeros;
   - terms in the gitignored `fixtures-raw/scrub-terms.txt` (`term` or `term => replacement`): friends' names, addresses, Venmo notes (replace notes with fixed, believable stand-ins that keep their shape, never random text).

   It then checks its own output and **refuses** any message where a private value from `.env` survives (also entity-encoded or unaccented), printing only rule names.
3. **Name** each new message: add `<gmail-id> => <case-name>` (e.g. `1a1c754b00059d83 => direct-request`) to the gitignored `fixtures-raw/names.txt`, delete its `<gmail-id>` folder, and scrub again. The folder becomes `<case-name>/` with `id` `<parser-id>-<case-name>`. With every message named, re-scrubbing rewrites the committed fixtures in place: `git status` showing no changes under `packages/domain/test/fixtures/` confirms the scrubber still produces exactly what was reviewed.
4. **Review by eye**: open every file (`body.html` in a browser). No names, card digits, addresses, usernames or overly personal notes may survive. Run `gitleaks dir packages/domain/test/fixtures -c .gitleaks.private.toml --redact` as a second check.
5. Write `packages/domain/src/parsers/<parser-id>.ts` and register it in `registry.ts` (more specific parsers first). Add edge-case tests to `parsers.test.ts`.
6. Add `expected.json` for each fixture and check every value against the email by hand (amount, last 4, merchant, date).
7. If it needs routing config (new issuer), add the issuer to `CardIssuer` (contracts), DESIGN §7 and `.env.example` (placeholder digits only).
8. Update this table.

## Things parsers must never do
- Call the LLM or the network, or read config.
- Guess an amount: if the amount pattern doesn't match exactly, return `unparsed`. Convert amounts with `parseMoneyToCents` (via `amountCents` in `parsers/helpers.ts`); never use `parseFloat` × 100.
- Take a date from the UTC send time: use `sentDate(view)` / `localDateOf(internalDate)` for the New York date.
- Build a `YYYY-MM-DD` by hand: a date written in the email goes through `slashDate` / `longDate` (`parsers/helpers.ts`) or `localDateFrom(year, month, day)` (`dates.ts`), which reject dates that don't exist.
- Log message content, or put it in an `unparsed` reason.
