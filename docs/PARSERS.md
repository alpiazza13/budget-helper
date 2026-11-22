# Email parsing

## How a message is handled
1. **Ingest filter**: only messages whose `From` is in `INGEST_SENDERS`, or that come from `SELF_EMAILS` and are either a forward of an allowlisted sender or match `CALCIO_SUBJECT_REGEX`. Everything else in the inbox is never stored.
2. **Unwrap forwards**: if the message is a forward (`Fwd:` and a "Forwarded message" block), the inner `From`, `Subject`, `Date` and body are extracted. The envelope sender is kept separately, because it decides Venmo account ownership.
3. **Parser selection**: the first parser in the registry whose `matches(meta)` is true.
4. **Parse** → `ParsedEvent[]`. Parsers are pure functions with no AI, no I/O, and no exceptions for format drift (they return `unparsed` with a reason).

## Parser contract
```ts
interface EmailParser {
  id: string;                                   // e.g. 'wellsfargo-card'
  matches(meta: MessageMeta): boolean;          // sender/subject only
  parse(msg: DecodedMessage): ParseResult;      // { events: ParsedEvent[] } | { unparsed: reason }
}
```

## Current parsers
| id | Matches | Extracts | Notes |
|---|---|---|---|
| `wellsfargo-card` | from `alerts@notify.wellsfargo.com`, subject starts "You made a purchase" | amount ("You made a purchase of $X"), last 4 ("credit card ...NNNN"), merchant ("Merchant: …", strip trailing phone/city/state/country), date ("Date: MM/DD/YYYY") | One purchase per message. Same-subject alerts share a thread. |
| `bofa-card` | from `onlinebanking@ealerts.bankofamerica.com`, subject "Credit card transaction exceeds alert limit…" | TBD from captured fixture | Partner's card (routes via `bofa:*`). |
| `target-card-forwarded` | forwarded from self; inner sender `TargetCard.Services@…target.com` | TBD from captured fixture | Owner's card (routes via `target:*`). |
| `venmo` | from `venmo@venmo.com` (direct or forwarded) | direction, counterparty display name, amount, note, date | Subjects: `You paid {name} ${amt}` → payment; `{name} paid you ${amt}` and `{name} paid ${amt} to your Venmo account…` → received; `{name} requests ${amt}` → **ignored**; `Your {Month} {Year} transaction history` → **ignored**. Account owner from envelope (forwarded by self → self; direct → `VENMO_DIRECT_OWNER`). |
| `calcio-update` | from self, subject matches `CALCIO_SUBJECT_REGEX` | raw text + sent time | Fields extracted by AI (DESIGN §9). |

## Adding or fixing a parser
1. Capture samples: `pnpm fixtures:capture --query 'from:sender@example.com newer_than:60d' --limit 5` → `fixtures-raw/` (gitignored).
2. Scrub: `pnpm fixtures:scrub` → `packages/domain/test/fixtures/<parser-id>/*.eml`. **Open each file and check** that no names, digits or addresses survived.
3. Write `packages/domain/src/parsers/<parser-id>.ts` and register it in `registry.ts` (more specific parsers first).
4. Add golden tests: each fixture → expected `ParsedEvent[]` JSON next to it (`*.expected.json`).
5. If it needs routing config (new issuer), add the issuer key format to DESIGN §7 and `.env.example` (placeholder digits only).
6. Update this table.

## Things parsers must never do
- Call the LLM or the network.
- Guess an amount: if the amount pattern doesn't match exactly, return `unparsed`. Convert amounts with `parseMoneyToCents` from `@budget-helper/domain` (it returns `undefined` for anything ambiguous); never use `parseFloat` × 100.
- Take a date from the UTC send time: use `localDateOf(internalDate)` for the New York date.
- Log message content.
