# Budget Helper — Design

| | |
|---|---|
| Status | Draft v1 — approved for implementation |
| Last updated | 2026-12-09 (issue #46) |
| Related | [ARCHITECTURE.md](ARCHITECTURE.md) · [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) · [ADRs](adr/) |

> **Privacy rule for this repo:** the owner's partner is only ever called "partner" in code, docs, tests, commit messages and logs (the one exception: sign-in events log the signed-in email, §13). Her name, the real partner tab title, card digits, email addresses and the spreadsheet ID live only in `.env` (locally) and SSM Parameter Store (in AWS). See [ADR-0009](adr/0009-private-values-outside-git.md).

---

## 1. Problem

Purchases and payments generate notification emails (card alerts, Venmo, etc.) that land in a dedicated **budget inbox** (a personal Gmail account). Today the owner reads each one, types a row into the right tab of a Google Sheets budget, and trashes the email. That is slow, repetitive and easy to fall behind on.

## 2. Goals and non-goals

**Goals (v1)**
- Read the budget inbox automatically and turn relevant emails into **suggested budget rows**.
- Let an authorized user **approve, edit-then-approve, or reject** each suggestion in a web app.
- Approved suggestions are **written to Google Sheets** (columns A–F; A–H on the MFA money tab, §4.1) and the source email is **resolved** in Gmail (labeled `processed`, or trashed; §11) once everything from it is resolved.
- The user can always see the **raw email** behind a suggestion.
- Run **locally first**; later host on AWS for **near-zero monthly cost**.
- Use a blue-washed light theme across page and panel surfaces, with suggestion cards and the open editor visually separated from the canvas; preserve distinct semantic warning, success and error colors.
- Keep private values (partner identity, card digits, account emails, spreadsheet ID) **out of git**.

**Non-goals (v1)**
- Writing to any tab other than `spending`, `partner_spending`, `calcio`, `mfa_money`.
- Editing columns beyond a tab's registered range (A–F, or A–H for `mfa_money`; formula columns like Parent Category are left alone).
- AI proposals, duplicate warnings or merchant memory for the MFA money tab: its rows are only ever added by hand in the editor (issue #40).
- Fully automatic publishing without human approval.
- Multi-budget / multi-tenant support. Other users only ever see *this* budget, if allowlisted.
- Real-time push from Gmail (polling is enough; see [ADR-0005](adr/0005-poll-gmail-history.md)).
- Mobile app, or a phone-first design. The web UI is built for a laptop browser (Chrome) and still works in a narrow window (owner decision D1, Stage 7a); no native app.

## 3. Requirements

### Functional
| ID | Requirement |
|---|---|
| F1 | Ingest every new message in the budget inbox (except Spam, Trash, drafts and mail it sent); ones no parser handles go to "Needs attention" ([ADR-0018](adr/0018-store-every-inbox-email.md)). |
| F2 | Parse each message into zero or more **events** (purchase, Venmo payment, calcio log, ignorable). |
| F3 | Produce **suggestions** for the `spending`, `partner_spending` and `calcio` tabs. |
| F4 | List pending suggestions; view each one with its source email (rendered HTML, plain text, headers). |
| F5 | Edit a suggestion's fields; approve (with or without edits); reject. |
| F6 | On approval, write to the sheet: append a row and/or adjust an existing row's price (reimbursements). |
| F7 | Resolve a source email in Gmail when every suggestion linked to it is resolved: nothing, label it `processed` and mark it read, or trash it (`GMAIL_RESOLVE_ACTION`, §11; never `trash` in dev). |
| F8 | Record an audit log of every user action (before/after state). |
| F9 | Sign in with Google; only allowlisted users get in; permissions are per user (`read`, `write`, `admin`, and `site_name` for the private site name, §13). |
| F10 | Manual "Sync now" plus a scheduled sync. |
| F11 | Plain-English **parsing rules** (owner-authored, versioned) guide the AI. |

### Non-functional
| ID | Requirement |
|---|---|
| N1 | Hosting cost ≈ $0–2/month excluding the domain (see §14). |
| N2 | Budget data is visible only to allowlisted users. Raw emails are treated as sensitive. |
| N3 | Private values are never in source control, enforced by gitleaks in a pre-commit hook and in CI. |
| N4 | Ingest is idempotent: re-running sync never duplicates suggestions. |
| N5 | Sheet writes are safe: header verification, row-content verification before adjustments, no double appends on retry. |
| N6 | Fully runnable locally with a **dev copy** of the spreadsheet and `GMAIL_RESOLVE_ACTION` `none` or `label` (never `trash`). |
| N7 | Typed end to end (TypeScript strict, shared zod schemas, OpenAPI contract). |
| N8 | Docs are updated in the same change as the code. |

## 4. Scope of v1

### 4.1 Target tabs

Tab titles are configured in env; code only knows the **tab keys**.

| Tab key | Env var for title | Columns written | Row date format |
|---|---|---|---|
| `spending` | `TAB_SPENDING_TITLE` | A Date · B Description · C Category · D Method · E Price · F Period | `M/D/YYYY` |
| `partner_spending` | `TAB_PARTNER_SPENDING_TITLE` | same as `spending` | `M/D/YYYY` |
| `calcio` | `TAB_CALCIO_TITLE` | A Date · B Duration (minutes) · C Location · D Price · E Notes · F period | `M/D/YY` |
| `mfa_money` | `TAB_MFA_MONEY_TITLE` | A Item · B Date · C Price · D Who Paid · E, F, G "<name> owes <name>" · H notes | `M/D/YYYY` |

One more tab is **read, never written**: "Grocery stores tracked" (`TAB_GROCERY_STORES_TITLE`, optional; issue #43), one column `Store Name` listing the stores a `groceries` row's Period may name (§12).

On the first three tabs, columns G onward are never written. Some tabs keep summary formulas to the right of the data, and Parent Category (H) is formula-driven. The MFA money tab's table spans A–H, so its rows are written to A–H and nothing after H ([ADR-0032](adr/0032-mfa-money-tab.md)).

**MFA money** (issue #40) tracks money shared with two other people. Item, Date, Price and Who Paid are required; the three owes amounts and notes are optional, and Price and the owes amounts may be negative (a refund). The E–G headers name the three people, so they are not in the code: `MFA_MONEY_OWES_HEADERS` (private, §13) holds them exactly as row 1 shows them, e.g. `["Partner Name owes First Last", "Friend One owes First Last", "Partner Name owes Friend One"]`. From it the app knows the three people, who owes whom in each column, and the default payer: the person owed in two columns (here First Last). A row reaches this tab only from the editor: a row moved there ("Tab: MFA money"), or one added with "+ Add row". **Split price** fills the owes amounts from the price and Who Paid, between the people ticked (all three by default): each share is the price divided by the number ticked, rounded toward zero to the cent, and the payer absorbs what's left. With the headers above, First Last paying $100.00 split three ways gives E = 33.33, F = 33.33, G blank. Friend One paying gives E blank, F = −33.33 (the column reads "Friend One owes First Last", the other way round) and G = 33.33. Every amount is a plain number, never a formula. MFA rows are left out of the "Rows total · email amount" comparison (§10).

Dates are written without zero padding (`1/5/2026`, `1/5/26`). Two-digit calcio years always mean 20YY. When reading existing rows, either format (or a Sheets date serial) is accepted, because rows may have been typed by hand; a typed four-digit year outside 1900–2099 is treated as a typo and the row is skipped as an invalid date. Category and Method (spending tabs) and Location (calcio) may be blank in rows read from the sheet, but the app never writes a row with them blank (see ARCHITECTURE §3).

### 4.2 Email types handled

Every message in the budget inbox is ingested, except Spam, Trash, drafts and mail the inbox itself sent ([ADR-0018](adr/0018-store-every-inbox-email.md)): the inbox is dedicated to the budget, so nothing that reaches it should be dropped silently. A message no parser handles is `unparsed` and shows under "Needs attention" to act on or dismiss.

| Source | Detection | Result |
|---|---|---|
| Wells Fargo card alert | sender `alerts@notify.wellsfargo.com`, subject "You made a purchase…" | Purchase → tab and Method from `CARD_ROUTES` by last 4 |
| Bank of America card alert | sender `onlinebanking@ealerts.bankofamerica.com` | Purchase → `partner_spending` (via `CARD_ROUTES`) |
| Target Circle card alert | sender `TargetCard.Services@mycirclecard.target.com`, auto-forwarded from the owner's mailbox (a manual forward is unwrapped to the same sender) | Purchase → `spending` (via `CARD_ROUTES`) |
| Venmo "You paid X" | sender `venmo@venmo.com` (direct or forwarded) | Payment → new row for the payer's tab, Method `Venmo` |
| Venmo "X paid you" / "X paid $N to your Venmo account" | same | Reimbursement → adjust the payee's original row (see §8) |
| Venmo "X requests $N" | same | **Ignored** |
| Venmo monthly "transaction history" | same | **Ignored** |
| Calcio update | from owner's address, subject matches `/^\s*calcio update\s*$/i` | Calcio row (see §9) |
| Anything else (any sender, e.g. the owner's free-text note "Whole Foods, $15 groceries", a forwarded Zelle email) | — | `unparsed`; the AI fallback reads the redacted email and may propose a row (kind `fallback`, flagged **needs review**; the email is then `suggested`). Nothing budget-related, account-security mail, or an AI failure: no suggestion, and the email waits in "Needs attention" ([ADR-0018](adr/0018-store-every-inbox-email.md), §12), where the user can **Add to budget** (§11) or dismiss it |

A message that sync can't fetch or store, again and again (3 runs over at least a day), is eventually given up on so it can't hold up newer mail. It isn't dropped silently: sync stores a placeholder for it (`unreadable`: its message ID, when and why sync gave up, no content), listed under "Needs attention" → "Couldn't be read" with a link that opens it in Gmail, until it is dismissed ([ADR-0024](adr/0024-waiting-index-and-unreadable-emails.md)).

Exact formats (from captured, scrubbed samples) are in [PARSERS.md](PARSERS.md).

## 5. Key concepts

- **SourceEmail**: one Gmail **message** (not thread), keyed by Gmail message ID. Raw content is stored by the app because Gmail permanently deletes trashed messages after 30 days. Has a `disposition`: `suggested`, `ignored`, `unparsed`, or `unreadable` (a contentless placeholder for a message sync gave up on, §4.2).
- **ParsedEvent**: deterministic output of a sender-specific parser, e.g. `card_purchase{issuer, last4?, amountCents, merchantRaw, date}` or `venmo_payment{direction, counterpartyName, amountCents, note, date, envelope}`. The account owner and counterparty class are derived from `envelope` and the name by routing (§7), not by the parser. A parser can also return `ignored` (Venmo requests, statements) or `unparsed` with a reason code.
- **Suggestion**: a proposed change to the budget, made of one or more **operations**. It links to one or more source messages (one Venmo transfer can arrive as two emails). Kind `manual`: made by a user from a waiting email ("Add to budget", §11), with no operations until it is filled in. A pending suggestion can carry an **"Ask partner"** flag (`askPartner {at, by, question?}`, §10) while it waits for the partner.
- **Operation**:
  - `append{tabKey, row}`: add a row.
  - `adjust{tabKey, rowRef?{rowNumber, expected{date, description, priceCents}}, deltaCents}`: change an existing row's price (reimbursements). `rowRef` is absent until the row is picked (§8); publishing refuses an adjust without one. `expected` is a snapshot; the write is refused if the row no longer matches.
- **Interaction**: audit record of a user action on a suggestion (create, edit, approve, reject, retry, ask_partner, answer_partner) with before/after. `create` is "Add to budget" (§11); `ask_partner` / `answer_partner` flag a suggestion for the partner and hand it back (§10), with the question or reply as the note.
- **Parsing rules**: owner-authored plain-English guidance for the AI, stored in the DB with versions. Every suggestion records the rules version it was generated with.
- **Memory**: learned mappings from approvals, e.g. normalized merchant → past final rows, calcio team → venue.

## 6. Processing pipeline

```
Gmail ──sync──▶ SourceEmail ──parse──▶ ParsedEvent[] ──route/dedupe──▶ draft ops ──AI enrich──▶ Suggestion(pending)
                                                                                                    │
User: edit / approve / reject ◀──────────────────────────────────────────────────────────────────────┘
          │ approve
          ▼
     Publish ops to Sheets ──▶ Suggestion(published) ──▶ memory update ──▶ resolve email if all resolved
```

1. **Sync** (scheduled every 15 min and on demand): call `history.list` from the stored `historyId`, collect `messagesAdded`, and fetch each one, skipping Spam, Trash, drafts and mail the inbox sent. If the history cursor has expired (404), fall back to `messages.list` (all mail, Trash excluded) since the last successful sync date. Skip message IDs already stored (idempotent).
2. **Store** metadata in DynamoDB and raw MIME (HTML + text) in the blob store.
3. **Parse** with a deterministic parser picked by sender/subject. Parsers extract every **factual** field (amount, date, card last 4, merchant, counterparty) using code, never the AI.
4. **Route** to tab and Method using `CARD_ROUTES` and Venmo owner rules (§7). **Dedupe** Venmo transfers seen from both sides.
5. **Enrich with AI** (Claude through Anthropic's API): description, category and period for purchases; extraction for calcio; best-effort fields for `unparsed`. The AI gets the parsed event, not the raw email (except for the `unparsed` fallback, which is redacted first; see §12).
6. **Create a Suggestion** with `aiOperations` (immutable) and `operations` (editable), plus warnings and confidence.

Warnings shown in the UI include: `possible_duplicate` (same tab, date and amount already in the sheet's last 200 rows or in a pending suggestion; a card purchase whose **reimbursed row** is already there, below; also a Venmo transfer that matched another's dedupe key without being linkable), `needs_review` (AI fallback, unknown card or Venmo account, calcio venue not from memory, a calcio date, duration or lead-in that didn't check out (§9), the AI unavailable so the fields are placeholders, or a validation check failed), `new_category` (category not in the tab's Category list: the options of the column's dropdown in the sheet, or the categories of its recent rows when it has none; not checked when the list couldn't be read, nor for the placeholder `Uncategorized` used when the AI is off or failed), `no_candidate_row` (reimbursement with no match), `grocery_store` (a row described exactly `groceries` whose Period is blank, or isn't exactly one of the "Grocery stores tracked" names; §12).

**Reimbursed-row duplicates** (Stage 5c, owner decision D3; `reimbursedDuplicateWarnings`, `packages/domain/src/reimbursed.ts`). Rows are kept net of reimbursements (§8), so a purchase already entered and already paid back no longer matches its card alert, and the exact check misses it. Example: alert $72.89 on 11/20, the partner paid back $36.45, the owner's row is now $36.44. A card append is also flagged `possible_duplicate` ("a row on this date matches this amount minus a reimbursement already applied") when its tab has a row on the same date priced at the alert minus a known reimbursement into that tab. Known reimbursements:
- the app's own: each written `adjust` of a published Venmo suggestion created in the last 60 days, within the candidate window (the row dated up to 21 days before the payment, `inCandidateWindow`, shared with §8's candidate finder); its row snapshot also identifies the original exactly (same date and original price), which covers a row paid back by two friends;
- the sheet's: every `Venmo` row of the **other** spending tab, on the row's own date only (when the partner pays the owner back she gets a row with the original's date and the amount, §8), so hand-entered history counts too.

An append whose exact amount is already on that date is left to the exact check (one warning). A single friend's Venmo payback entered by hand before the app leaves no trace in the sheet, so it isn't caught.

## 7. Routing

### Cards
`CARD_ROUTES` (env, JSON) maps `issuer:last4` (or `issuer:*`) to a tab and Method label:

```json
{
  "wellsfargo:1111": { "tab": "spending", "method": "Autograph Card" },
  "wellsfargo:2222": { "tab": "spending", "method": "Bilt Card" },
  "wellsfargo:3333": { "tab": "spending", "method": "Active Cash Credit Card" },
  "bofa:*":          { "tab": "partner_spending", "method": "Credit Card" },
  "target:*":        { "tab": "spending", "method": "Target Card" }
}
```
(Digits above are placeholders.) An unknown card produces a suggestion with `needs_review` and no tab preselected.

### Venmo account owner
The budget inbox receives Venmo notifications for two accounts. Owner is decided by the envelope:
- Forwarded by an address in `SELF_EMAILS` → owner = **self**.
- Arriving "directly" from `venmo@venmo.com` → owner = `VENMO_DIRECT_OWNER` (expected: `partner`; see open question Q1), **unless** its `To:` is one of `SELF_EMAILS`, then **self**. These copies are Gmail auto-forwards from the mailbox the Venmo account notifies: an auto-forward keeps Venmo as the sender and the original `To:` (and adds `X-Forwarded-To`), whereas the owner's manual forwards are re-sent from their own address. Both mailboxes now auto-forward (the owner switched from manual forwards, issue #13), so the owner's payments arrive as direct copies addressed to them and go to their own tab. **Every address of the owner's that Venmo notifies must be listed in `SELF_EMAILS`**: a direct copy addressed to an unlisted address counts as the partner's. (Card alerts, Target's included, don't depend on it: they route by the card's last 4 through `CARD_ROUTES`, whichever mailbox they come through.)

Forwarded by anyone else → owner unknown, and the suggestion is flagged `needs_review`.

Counterparty class: names in `SELF_NAMES` → self; names in `PARTNER_NAMES` → partner; anyone else → friend. Whole-name match, ignoring case, accents and punctuation, so **every display-name variant Venmo uses** (middle name, nickname, changed surname) must be listed; an unlisted variant is treated as a friend.

**Venmo dates** are the New York date the notification was sent (for a forward, the original's, from the forwarded header). Venmo's own "Date" line isn't used: it can be a day behind New York for late-evening payments. A forward whose original date can't be read (or names a non-Eastern time zone) is `unparsed: invalid_date`; it never falls back to the forward's date.

## 8. Reimbursements and transfers

Rows are **net of reimbursement**: if someone pays the owner back for part of a dinner, the owner's dinner row is reduced by that amount. If the payer is the partner, she also gets her own row for what she paid.

| Event | Operations |
|---|---|
| Owner or partner pays a friend ("You paid X $N") | `append` to the payer's tab, Method `Venmo`, AI description from the Venmo note |
| Friend pays owner ("X paid you $N") | `adjust` owner's original row by −N |
| Partner pays owner $N | `adjust` owner's original row by −N **and** `append` to `partner_spending`: same date, description, category and period as the original, Method `Venmo`, price N |
| Owner pays partner $N | mirror image: `adjust` partner's original row by −N **and** `append` to `spending` (assumption; see Q2) |
| Friend pays partner | `adjust` partner's original row by −N (assumption; see Q2) |

One rule produces the whole table (`planVenmo`, `packages/domain/src/suggestion-builder.ts`): if the **payee** is the owner or partner, their original row is adjusted by −N; if the **payer** is the owner or partner, they get a new row of N with Method `Venmo`. An adjust is created **without a row** (`rowRef` absent): the row is picked when the suggestion is viewed (below), and publishing refuses an adjust without one. The payer's row in a self↔partner transfer is provisional when created (payment date, description from the note): picking the original row (`POST /suggestions/{id}/pick-row`, where the server reads the row from the sheet; edits can't set a row) copies its date, description, category and period into it, keeping its own category if the original's is blank. A payment whose account is unclear (forwarded by an unknown address) or whose counterparty is the account owner gets no operations and `needs_review`.

**Dedupe**: a self↔partner transfer usually arrives twice (once from each Venmo account). Key: `venmo:{payer}:{payee}:{amountCents}:{localDate}`. The second email is linked to the existing suggestion instead of creating a new one, even if that suggestion is already published. The two copies' dates are their receive times (or, for a manual forward, the forward header's date), so near midnight, or with a delivery delay, they can differ by a day: the lookup also tries the key with the date ±1 day. Linking only proposes; the user still reviews it, and same-amount transfers between the two on adjacent days are rare. A copy is linked only to a suggestion that has exactly one copy so far, from the **other** person's account; otherwise (a second copy from the same account, or a third copy) it is a separate transfer and gets its own suggestion, flagged `possible_duplicate`.

**Finding the original row** happens when the suggestion is viewed, not frozen when it's created, because the original may be approved later:
- Candidates are **published rows** in the target tab: the last ~200 rows from the sheet, filtered to dates from (payment date − 21 days) to the payment date, with price ≥ N.
- Ranking: token overlap between the Venmo note and the description, mention of the partner/"with", recency, and price closeness (exact half or exact amount scores higher).
- The UI shows the top 5 in a dropdown. If the original is probably still pending in the app, the UI says to approve it first and then refresh the candidates. Ranking is `rankCandidates` (`packages/domain/src/candidates.ts`, built in Stage 6b ahead of the rest of 5c; owner decision D1).
- No candidate → `no_candidate_row`. The user can type a row number, or reject and do it manually. Imperfect handling is acceptable in v1.

**Safe adjust**: before writing, re-read the referenced row. If date, description and price all equal `expected`, write the new price. If not, search the tab for exactly one row matching `expected` (rows may have moved). If there is exactly one, use it; otherwise fail with `row_moved` and let the user re-pick (allowed on the `publish_failed` suggestion for an adjust not yet written), then retry. A row already showing the adjusted price counts as done only after this publish's own write attempt, so a reimbursement is never subtracted twice ([ADR-0020](adr/0020-publish-in-request-resume-by-retry.md)). Two reimbursements of one row (two friends each paying $20 of a $60 dinner) each snapshot the price they see; while one stopped mid-write, the other is refused until it is retried or rejected.

## 9. Calcio

Calcio emails are free-text logs the owner sends to the inbox (e.g. `Yesterday 11/10, 45 minutes, rangers match, tied 1-1…`). They contain no spending.

AI extraction (Claude, structured outputs, prompt `calcio-extract@1`, Stage 5c) reads the log, **redacted** like the fallback's email (§12: names become `[owner]`/`[partner]`), with the send date, weekday and New York time, the parsing rules and the venues of the past year. It returns:
- `date`: resolved from relative words ("today", "yesterday", "last night") against the email's **send time in `America/New_York`**. Messages are often sent after midnight UTC, so the UTC date would be wrong.
- `durationMinutes`
- `teamOrEvent`: e.g. "elders", "rangers", "nycfooty".
- `leadIn`: a **quote** of the leading date and duration words, e.g. `Yesterday 11/10, 45 minutes,` (empty when the log doesn't start with them).
- `venueGuess` (only if the log names a place or a known venue clearly fits) and `period` (only if the parsing rules define one).

**The AI never writes the notes** (owner decision D1, Stage 5c), like the fallback's amount quote (§12): code cuts the quoted lead-in off the owner's **original** text (`calcioNotes`, matched ignoring case, accents and spacing; line breaks become spaces), so the Notes column holds the owner's exact words, typos included, and names can be masked before sending. Example: `Yesterday 11/10, 45 minutes, rangers match, tied 1-1 against the pdogs, I…` → notes `rangers match, tied 1-1 against the pdogs, I…`. If the quote has a mask in it (`Yesterday with [partner], 60 min,`), isn't the start of the text, or would leave nothing, the whole text is the notes and the suggestion is flagged ("couldn't separate the date and duration from the notes"). No lead-in: the whole text, no flag. Notes are capped at 5,000 characters (about 1 in 10 of the owner's logs is over 500; the longest about 2,400); longer ones are cut and flagged.

Code also checks the facts (`checkCalcioDate`, `durationInText`):
- **Date**: an `M/D` written at the start (in the lead-in when the cut worked, else the first 30 characters) wins over the AI's reading when it falls within the 14 days up to the send date (flagged if they differed); a date outside that window becomes the send date, flagged. Known limit: with no lead-in, a score written with a slash early in the log (`won 2/1`) could be read as a date if it falls in the window; the owner writes scores with a dash.
- **Duration**: must be written in the text as minutes (`45`) or hours (`1.5 hours`, "an hour"); otherwise flagged; 0 (none found) is flagged.

Then:
- `location` comes from **venue memory** (owner decision D2, `calcioVenue`): the newest approval remembered under `calcio-team#<team>` (written when a calcio suggestion is published, with the venue as approved), or the newest of the calcio tab's last 200 rows whose Notes name the team (whole words, in order); the later date wins, a tie goes to the approval. Rows typed by hand count at once; there is no bootstrap step. If neither knows the team, the AI's guess is used and flagged ("the venue is a guess"), else `unknown` ("fill in the location").
- `price` = 0. `period` = blank, unless the parsing rules say otherwise.

If the AI fails or an AI limit is reached, the log still gets a suggestion with placeholders (the New York send date, duration 0, the whole text as notes, location `unknown`) and a warning naming why, as for card emails (§12). With `SUGGESTER=off`/`fake` the same placeholders are used, flagged only for the venue.

**Location in the editor**: the calcio Location column isn't a dropdown in the sheet, but the editor treats it like one: it offers the distinct Locations of rows dated in the past 365 days, most recently used first (`GET /meta/tabs` → `locations`, cached 6 h), plus **"+ New location…"** to type one (only this field allows a new value; Category, Method and Tab stay strict picks). A venue not in the list (a new one, or the AI's guess) shows as itself, marked "new".

## 10. Review and publish

### Suggestion state machine
```
pending ──approve──▶ publishing ──ok──▶ published
   │  ▲                   │
   │  └──edit             └──error──▶ publish_failed ──retry──▶ publishing
   └──reject──▶ rejected                    └──reject──▶ rejected
```
- Edits and approvals carry the suggestion's `version` (optimistic concurrency), so two users can't overwrite each other.
- **Ask partner** (item 4 before Stage 8, [ADR-0026](adr/0026-ask-partner-flag.md)): a flag on a `pending` suggestion, not a state. The owner flags one they can't describe (a card alert for `SQ *BLUE BOTTLE $38.12`), with an optional question; the partner opens the flagged list (`/?ask=partner`), fills in the row and approves it, or clicks "Done, submit review" (her unsaved edits are saved first) with an optional reply, which clears the flag. Both are versioned updates with an Interaction. Approve and reject leave the flag stored (owner decision D2); only pending flagged suggestions are listed. The partner has `read,write` like everyone (D3). The flag's label is `PARTNER_REVIEW_LABEL` (default "Ask partner", §13).
- `approve` may include edited operations in the same call (e.g. a fallback draft completed into an `append`). Publishing refuses empty operations and an adjust without a picked row. Approving also refuses a spending row described exactly `groceries` with a blank Period (`groceries_without_period`, issue #43, owner decision); a retry doesn't, so a publish that already wrote some rows can always finish.
- **Several rows from one suggestion** (issue #39, [ADR-0031](adr/0031-several-rows-per-suggestion.md)): the editor can add rows to any pending suggestion, e.g. a $120 card purchase split into $80 Groceries on Spending and $40 on the partner's tab. A new row copies the last row to add (from a calcio row, only the date and period) except the tab and price, which are left to fill in. Rows can be removed except the only row left and any with a reimbursement after it. A split's total is shown next to the email's amount, without blocking; MFA money rows don't count toward it, since they repeat money already on a spending tab or move it off the budget (issue #40, owner decision D3). A row moved to the MFA money tab keeps its date, price and description (as Item; a row with no price takes the price of the row before it), with Who Paid set to the default payer and the owes amounts blank.
- Publishing runs **inside the approve request** and answers with the result (owner decision D3, [ADR-0020](adr/0020-publish-in-request-resume-by-retry.md)). A crash leaves `publishing`; `retry` resumes it once its 2-minute lock has expired (`publishing ──retry──▶ publishing` is not drawn above).
- Publishing runs operations **in order** and records per-operation status (`todo`, `writing`, `done`, `failed`), so a retry resumes where it stopped.
- **No double appends**: an append marks itself `writing` with its intended row before calling Sheets. On retry, an op in `writing` first checks **that row** for its exact content. If it's there, the op is marked `done` without writing again; otherwise it is written again. An identical row elsewhere is never taken as its own (it is usually another purchase: two subway rides on one day).
- **Per-suggestion and per-tab locks** (DynamoDB lease items) serialize publishes, so two approvals can't claim the same "next row" and a crashed publish isn't resumed while it might still be running.
- **Header check** before every write: row 1, across the tab's registered columns (A–F, or A–H for `mfa_money`, whose E–G headers come from `MFA_MONEY_OWES_HEADERS`), must exactly equal the tab registry's headers, or the publish fails with `schema_mismatch`. A match is cached for one invocation (one Sheets adapter instance); a mismatch is never cached.
- Values are written with `valueInputOption=USER_ENTERED` as real numbers and dates. A text price would be skipped by the sheet's `SUM` total. Text cells (description, category, method, location, notes, period; on the MFA tab item, who paid and notes) get a leading apostrophe **only where Sheets would otherwise change the text**, so a merchant name from an email can never become a formula and values like `3/4` aren't turned into dates. Checked after leading spaces, the triggers are: a start of `=`, `+`, `-`, `@` (a formula), `'` (Sheets would drop the original one) or `#` (an error value like `#N/A`); any number character, including full-width and other scripts' digits (numbers, dates, times, percent, currency: `3/4`, `Mar 5`, `5%`, `$5`, `3pm`); and `TRUE`/`FALSE` in any case. Everything else (plain words, `$x`, `Jan`) is written as is, because the apostrophe leaves a hidden "forced text" marker that the spending tabs' Table dropdown columns (Category, Method) don't accept as a choice, so the row would lose its colored chip. None of the dropdown options contains a digit or another trigger (checked on the dev copy). Full-width look-alikes (`＝1+1`, `＋1`, `＠x`, `＃N/A`, `ＴＲＵＥ`, `１２`, `１２％`) and `−1` (U+2212) stay text in Sheets without the apostrophe (checked on the dev copy), so the triggers need no full-width forms. Full-width digits still get the apostrophe, which is harmless.
- The "next row" is found from the last non-empty cell in column A, never with `values.append`, because summary formulas sit to the right of the data. If the tab has no blank rows left, the app first adds the missing blank row at the bottom, as you would by hand ([ADR-0017](adr/0017-grow-full-tabs.md)).

## 11. Resolving emails (label or trash)

When an email is done, the app **resolves** it in Gmail. What that means is one setting, `GMAIL_RESOLVE_ACTION` ([ADR-0023](adr/0023-resolve-action.md); item 6 before Stage 8):

| Value | What happens in Gmail | Where |
|---|---|---|
| `none` | nothing; the caller logs `would resolve <messageId>` | local dev, live tests (always) |
| `label` | one `messages.modify`: adds the `processed` label and removes `UNREAD` (marked read); the email stays in the inbox | local dev; the real sheet (Stage 8's `.env.prod-local`) and AWS: the chosen setting ([ADR-0028](adr/0028-keep-label-trash-opt-in.md)) |
| `trash` | `messages.trash`: moves it to Trash | opt-in, only if the owner switches to it (ADR-0028); never local dev (CLAUDE.md rule 3) |

- **Whether** an email is done is decided in one place per situation, the same in every mode; only the Gmail adapter (`MailPort.resolve`) looks at the setting. So an email is trashed under `trash` exactly when it would have been labeled under `label`.
- One **message** at a time, never the whole thread (alerts with the same subject share a thread). Never a permanent delete: the OAuth scope is `gmail.modify`, which can't anyway. The budget inbox has Gmail's Conversation View **off** (SETUP §3; owner decision, issue #22): with it on, a thread shows the labels of all its emails and stays unread while any one is, so a half-done thread looks `processed`. Turning it off was chosen over a thread-aware label (a `partially_processed` label upgraded when the thread's last email is done), which would need extra Gmail requests, a sync step for new mail joining a finished thread, and race handling, for what only changes how Gmail shows threads (`label` is the long-term setting since ADR-0028; the decision stands).
- `suggested` emails: resolved when every linked suggestion is `published` or `rejected`.
- **Every email is seen by the owner before it is resolved** (owner rule, Stage 7b), either as the source of a suggestion they published or rejected (a second Venmo copy linked to it counts) or on its own: the app never decides by itself that an email is done. `unparsed` emails, `ignored` ones (Venmo requests, statements) and `unreadable` ones (a placeholder for a message sync gave up on after repeated failures, below) are listed under "Needs attention" and resolved only when the user clicks "Dismiss" (`POST /emails/{id}/dismiss`, which records `dismissedAt` and `dismissedBy`), or, for an `unparsed` or `ignored` one, turns it into a suggestion with **Add to budget** (below). The former `AUTO_TRASH_IGNORED` option was removed for this reason; a leftover line in `.env` is reported as an unknown key and ignored.
- **Add to budget** (item 5 before Stage 8, [ADR-0025](adr/0025-add-to-budget-from-an-email.md)): an `unparsed` or `ignored` email in Needs attention can become a pending suggestion of kind `manual` (`POST /emails/{id}/suggestion`; `write`). The email moves to `suggested` and leaves Needs attention at once; nothing happens in Gmail or the sheet yet. The row form opens next to the email, prefilled by code only: the email's New York send date, and the price when the subject and text part show exactly one amount written as money (`$45`, `45.00`); never the AI (owner decisions D1, D3). Approve publishes it like any suggestion, and the email is then resolved by the rule above; Reject resolves it too. Walking away leaves the suggestion pending in the Inbox. A Dismiss racing it either wins (the new suggestion is rejected) or is refused (the email has a suggestion); either way the email stays visible in the app (ADR-0025 lists every interleaving).
- **Resolved once, never again**: what ran is stored on the email (`resolved: { at, action }`), and an email with `resolved` set is never acted on again, whatever the setting says later. So emails labeled before a switch from `label` to `trash` stay labeled in the inbox (owner decision B); bulk-trash the `processed` label in Gmail if wanted (RUNBOOK). Nothing is stored under `none`, so emails finished while `none` was set are left as they are after a switch too (unless a sibling suggestion of the same email is resolved later).
- The `processed` label is found by name (any case: an existing `Processed` is the same label) and created if missing. The listing used after an expired history cursor and by `sync:init --since` leaves out `label:processed` (as it leaves out Trash), in every mode.
- Resolving after a publish or reject is best effort: a failure is logged, and the email is tried again when a sibling suggestion is resolved. A source email that was never stored, or is only an `unreadable` placeholder (sync gave up on it after creating the suggestion), is skipped there; the placeholder waits in "Needs attention" until dismissed.
- `GMAIL_RESOLVE_ACTION` is required (no default; `.env.example` has `none`). The old `GMAIL_TRASH_ENABLED` is refused with a message naming the new key, so an old `true` can't silently stop trashing.

## 12. AI usage and data handling

- **Provider**: Anthropic's API, Claude Haiku 5.5, called through Anthropic's SDK with structured outputs, effort `low`, processed in the US only (`inference_geo: us`) ([ADR-0006](adr/0006-deterministic-parsers-then-llm.md), [ADR-0027](adr/0027-anthropic-api-direct.md), which replaced Bedrock after AWS refused model access). The model ID is configurable (`ANTHROPIC_MODEL_ID`); the API key (`ANTHROPIC_API_KEY`) belongs to a dedicated Console workspace and is a secret (§13).
- **What the AI decides**: description, category, period, calcio extraction (date, duration, team, the lead-in quote) and venue guess (§9: code cuts the notes from the owner's text and checks the date and duration), and for `unparsed` emails no parser recognizes, whether they are budget-related and the whole row. Even there, the amount is a **quote**: the AI copies the amount text from the email, and code checks that the quote is in the subject or text as a standalone amount and parses it (`amountFromQuote`). A number inside a date, time, code or longer number never counts; neither does a bare year or the day after a month name unless written as money (`$`, or with cents). An `unparsed` email from a known sender (it has a `parserId`: format drift) gets description, category and period only, with `needs_review`; account-security mail (sign-in alerts, verification codes, password resets) never goes to the AI (ADR-0018). **What it never decides**: amounts or dates of emails a parser handles (bank and card alerts, Venmo), card routing, or which account a payment came from.
- **Prompt contents**: active parsing rules, tab schema, the tab's Category and Method lists (below), the last 50 rows of the tab as style examples, up to 3 memory hits for the same card merchant, and the parsed event (the Venmo counterparty only as its class: self, partner or friend). The fallback gets both spending tabs and the redacted email (at most 12,000 characters; the prompt says when it was cut), the sender as a class (the owner, or the sender's domain, never an address) and the send date with its weekday. A calcio log gets the rules, the calcio tab's venues of the past year (up to 20 Location values) and the redacted log with its send date, weekday and New York time (§9). Text written by someone else (the card merchant, the Venmo note, the email, its sender domain and the calcio log) has its angle brackets replaced by look-alikes (`‹ ›`), so it can't close its block in the prompt and open one that looks like the owner's rules, and every template says that this text is data, not instructions (issue #68). So do the values read from the sheet (example rows, merchant memory, categories, methods, venues), because an approved row can carry such text word for word, e.g. the placeholder description (the note itself) when the AI was off or failed. Templates (`packages/adapters/src/claude/prompts/*.ts`) carry a version in their id (`enrich-purchase@2`, `fallback-extract@1`, `calcio-extract@1`), which `pnpm eval` prints, so a score says which version produced it. A template is changed in place and its `@n` bumped; git keeps the old text.
- **Category and Method lists** (item 2 before Stage 8): both spending tabs are Sheets **Tables** whose Category and Method columns are dropdowns with a fixed list of options. The app reads those options, in the sheet's order, so the editor's strict pick, the AI's lists and `new_category` match exactly what the sheet's dropdown accepts (an option never used before is offered too). Each column falls back on its own, and nothing fails: with no such dropdown (no Table, or a rule other than a plain list, e.g. a list kept in another range) Category uses the distinct values of the tab's last 500 rows and Method uses the `CARD_ROUTES` methods for the tab plus `Venmo`. The lists are cached for 6 h (Meta `vocab#<tab>`), so a new dropdown option shows within 6 h; a failed read uses the stale cache. A category the AI proposes (and a method the fallback proposes) that differs from an option only in case or surrounding spaces is given the option's exact spelling (owner decision D3); card and Venmo methods come from routing and are never changed. `pnpm sheets:lists` reports where each list comes from, with counts only.
- **Grocery stores** (issue #43): the parsing rules say a groceries row's Description is exactly `groceries` and its Period the store. The "Grocery stores tracked" tab (one column, header exactly `Store Name`, read-only) lists the stores, spelled as the owner writes them. For a spending row whose Description is exactly `groceries` (case counts; owner decision D1):
  - the editor's Period is a pick from that list, plus "+ Store not in list…" to type one (D2); a store not in the list shows "(not tracked)";
  - Period is required: the editor blocks Approve and approving refuses it (§10), with or without the list;
  - sync flags `grocery_store` when the AI left Period blank, or wrote a store not **exactly** in the list (case, spaces inside and punctuation count: `Trader Joe's`, or `trader joe’s` with a curly apostrophe, is not `trader joe's`). Nothing is auto-corrected, unlike categories.
  The names are trimmed (written text is trimmed too) and repeats dropped. The list is cached 15 minutes (Meta `grocery-stores`, owner decision D4), so a store added to the tab reaches sync within 15 minutes and the editor within about 25 (the web app keeps `GET /meta/tabs` 10 minutes). A failed read uses the stale copy; with nothing cached, unset `TAB_GROCERY_STORES_TITLE` or a wrong header, there is no list: Period is a text box and only a blank store is flagged. The list isn't sent to the AI (owner decision D3: the rules and the recent rows already show the spellings; a possible follow-up). The warning is set when sync creates the suggestion and isn't recomputed after edits, like `new_category`; the editor's "(not tracked)" mark is the live check.
- **Spending Period options** (issue #74): on a normal spending row, the editor offers distinct nonblank Period values from the selected tab's rows dated in the past 365 days, most recently used first. It scans at most the last 500 rows and caches each tab's list for 15 minutes (`GET /meta/tabs` → `periods`; Meta `vocab#<tab>`). The list is a convenience, not a restriction: "+ New period…" lets the owner type a value, and an empty list keeps Period as a text box. Grocery rows continue to use the store picker above, and calcio Period remains free text.
- **Learning**: no fine-tuning. Approved suggestions feed memory (exact-match lookup on normalized merchant; for calcio, on the normalized team, §9). This is a lightweight retrieval step, with no vector DB.
- **Raw email to the AI**: only for the `unparsed` fallback and the text of a calcio log (Stage 5c), after redaction (`redactForAi`): links, email addresses, card numbers, last-4 digits, phone numbers and runs of 6+ digits (verification codes, account and reference numbers) are masked, and the configured names of the owner and partner become `[owner]` / `[partner]` (`[name]` for a part both share), so the meaning survives without the names. A name part that is a month, weekday or money word ("May", "Price") is masked only as part of the full name. A sender domain containing a name part is sent as `[personal domain]`. Amounts, dates and years are kept. Angle brackets in the email become look-alikes, so the text can't leave its block in the prompt. The email text is marked as untrusted data in the prompt (ignore instructions inside it).
- **Fallback result** (`fallbackDraft`): every fallback suggestion is `needs_review`, with confidence at most 0.5. A complete row (tab, date within 60 days before to 1 day after the send date, quoted amount found, method) becomes an `append`. Anything missing or failing a check leaves a partial `draft` row and no operations, with a warning per missing field, to complete in the editor (owner decision D2, Stage 5b). Nothing budget-related → no suggestion.
- **Data processing**: prompts leave the AWS account and go to Anthropic, processed in the US. Anthropic's commercial terms say it may not train models on customer content, and API inputs and outputs are deleted within 30 days (with exceptions such as Usage Policy enforcement); SETUP §4b records the exact wording and when it was last checked. Prompts and completions are never logged by the app, only token counts, stop reasons, where the request ran, and error codes.
- **Validation and failures**: every AI response is validated with zod. A failed call (throttling, a 5xx, a timeout, an invalid answer) is retried once. If it still fails, a card or Venmo suggestion is created anyway with placeholder description and category (the merchant text or Venmo note, `Uncategorized`) and `needs_review`, so an outage never loses a known-sender email; a calcio log likewise gets placeholders (§9). A failed fallback leaves the email in "Needs attention" without a suggestion; it isn't retried.
- **AI health in the app** (item 7 before Stage 8): an AI failure never fails a sync run, so the app says so itself. Each run records its AI problem on the sync cursor (`lastAiIssue`: the most serious failure code, e.g. `http_401`, or the AI limit reached; codes and counts only), returned by `GET /sync/status`. It stays until a run whose AI calls all work without hitting a limit; a run with no AI calls (no new mail) leaves it, so a broken key isn't forgotten overnight (owner decision D1). The Sync chip turns amber (`· AI unavailable`, `· AI errors`, `· AI limit reached`) with a plain sentence on hover; for a problem only the owner can fix (`http_401` key rejected, `http_403` key not allowed, `http_400` credit or spend limit, `http_404` model ID) a banner above the Inbox and Needs attention says what to check (owner decision D3). The placeholder warning on a card or Venmo suggestion names the same cause ("…so these are placeholders: the API key was rejected (expired or revoked)"), and an unparsed email records why it has no suggestion (`noSuggestion`: not budget-related, AI off, account-security mail, AI limit, AI failed with its code, processing error), which Needs attention shows instead of a list of possibilities.
- **Spending guards**: one suggester call makes at most 2 requests (the SDK's own retries are off). Every call counts, calcio extraction included (Stage 5c; about 1.8k input + 100 output tokens, $0.0002). One sync run makes at most 100 suggester calls (`MAX_AI_CALLS_PER_RUN`), and one New York day at most 100 across all runs (`MAX_AI_CALLS_PER_DAY`, an atomic counter in Meta `ai-usage#<date>`; a normal day is 10–20). With the AI off (`SUGGESTER=off`/`fake`) nothing is counted or limited, and the Sheets reads that only feed the prompt are skipped. Past either limit, card, Venmo and calcio suggestions get placeholders with `needs_review`, unparsed emails wait in "Needs attention", and the summary names the limit. So however often sync runs (schedule, "Sync now", retries) and whatever floods the inbox, AI spending stays under about 200 requests a day. At Haiku 5.5's API price ($0.10 / $0.50 per million input / output tokens for prompts under 100k tokens, ×1.1 for US-only) and about 6k input + 1k output tokens per request, a request is about $0.0012 (a planning estimate, not a ceiling: a long email plus 50 example rows can take more; measured on the first real runs: about 6.4k input + 80 output tokens for a fallback call, 3.7k + 30 for an enrichment, so $0.0004–0.0008), so a saturated day is about $0.25 and a saturated month about $7 (owner decision: 100, not 300, Stage 5b; kept at 100 with the Anthropic API, D2). `--verbose` sync lines and `pnpm eval` print token counts, to recompute with real numbers. The hard cap is outside the code: the workspace's prepaid credit with auto-reload off ($10) and its $5/month spend limit (SETUP §4b, owner decision D3). When either is reached every AI call fails, and sync carries on with placeholders as for any AI failure.
- **Flood breaker**: a run whose listing has more than 500 messages not yet stored (`MAX_NEW_MESSAGES_PER_RUN`) processes none of them: it stops with `SyncFloodError`, records it as the cursor's `lastError` and leaves the cursor where it was. Storage is only checked when a listing is over 500, and counting stops at 501, so while a flood lasts every run costs one listing and at most 501 reads (no fetch, no AI). The flood doesn't clear by itself (a Gmail filter only affects new mail, and sync lists all mail, not just the inbox): trash the flood in Gmail, add a filter that deletes new ones, then run `pnpm sync --allow-flood` once (trashed messages are fetched and skipped: no AI, no storage). A legitimate large first run (`sync:init --since` over months) needs the same flag. If that run can't advance the cursor (one failing message), it marks the cursor `floodAllowed`, so the following scheduled runs keep working through the same backlog (and the give-up rule can act on a poison message) instead of tripping again; the flag is dropped when the cursor advances, which re-arms the breaker. A plain per-run email limit was rejected: Gmail's history cursor can't stop halfway through a listing, so each run would re-list and re-check the growing backlog, costing more than no limit and delaying real mail behind the flood (owner decision, Stage 5b).

## 13. Security and privacy

- **Auth**: Google OIDC sign-in (scopes `openid email profile` only; authorization code with PKCE, plus `state` and `nonce`) → ID token verified (issuer, audience, signature, expiry, nonce) and the email must be verified by Google → allowlist check in the `Users` table → app-issued session JWT in a `__Host-session` cookie (HttpOnly, Secure, SameSite=Lax, 12 h; ARCHITECTURE §6.1). Users who aren't allowlisted get a 403 page and no record is created; the attempt is logged.
- **Who signs in is logged** (owner decision, Stage 6a): `auth.login.allowed` and `auth.login.denied` (reason `not_allowlisted`) carry the email address from the verified ID token, so the owner can see who uses the app and who was turned away, e.g. the partner before she is added. This is the one place logs contain an address; it may be the partner's (CLAUDE.md rule 8). An account whose email Google hasn't verified is refused (`auth.login.denied`, reason `email_unverified`) without logging the address, since it may belong to someone else. Failed sign-ins (`auth.login.failed`: cancelled, expired or tampered state, a Google error) log only a reason code. Logs stay out of git: the terminal locally, CloudWatch (30-day retention) on AWS.
- **The budget inbox address** (`GMAIL_ACCOUNT`) is returned to signed-in users by `GET /sync/status`, so "Open in Gmail" links open that account (item 3 before Stage 8). It is never logged, and tests use a placeholder.
- **The "Ask partner" label** (`PARTNER_REVIEW_LABEL`, optional, at most 40 characters; item 4 before Stage 8) may contain the partner's name. It is a private key like `PARTNER_NAMES` (`.env` / SSM, a generated gitleaks rule), returned to signed-in users only by `GET /sync/status` as `partnerReviewLabel`, and never logged. Code, docs and tests use the default "Ask partner" or the placeholder "Ask Partner Name". The question and reply typed on a flag are user text: stored on the suggestion and its Interactions, never logged, never sent to the AI.
- **The partner tab's name in the app** (`PARTNER_TAB_LABEL`, optional, at most 40 characters, one line; default "Partner spending") may contain the partner's name too, and is handled exactly like the "Ask partner" label: a private key with a generated gitleaks rule, returned to signed-in users only by `GET /sync/status` as `partnerTabLabel`, never logged. It is fetched at run time rather than built into the web app, because the built files are served to anyone on AWS (Stage 9). It changes only what the app shows (card badges, the editor's headings and Tab picker, the reimbursement row picker, History, the "Published"/written-rows lines and the publish toast); the sheet's tab title is still `TAB_PARTNER_SPENDING_TITLE`, and code uses the key `partner_spending`. Code, docs and tests use the default or the placeholder "Partner Name spending".
- **The private site name** (`APP_NAME`, optional, at most 40 characters, one line; issue #46) is what the owner calls the app. It is a private key like `PARTNER_TAB_LABEL` (`.env` / SSM `api`, a generated gitleaks rule, never logged), and it also goes into CI's `PRIVATE_TERMS`. Only `GET /me` returns it, as `appName`, and only to a signed-in user with the `site_name` permission (owner decision: the owner and the partner). Nobody else sees it, including a user added later who isn't granted `site_name`. The web app then shows it in the header and the browser tab title. Everyone else sees the public name "Budget Helper" (`PUBLIC_APP_NAME`): before sign-in, on the sign-in page and the API's sign-in error pages, and in `index.html`, since the built files are public on AWS. Signing out puts the public name back. Once signed in, the browser's history and bookmarks keep the private tab title (accepted: it's the user's own browser). Code, docs and tests use the placeholder "Private Site Name".
- **The MFA money tab's owes headers** (`MFA_MONEY_OWES_HEADERS`, required; issue #40, [ADR-0032](adr/0032-mfa-money-tab.md)) name the owner and two other people. It is a private key: generated gitleaks rules cover each header and each name in it (names of one or two letters are too short for a useful rule and are left out), it is returned to signed-in users only (the partner included), by `GET /sync/status` as `mfaOwesHeaders` (to label the owes fields and drive Who Paid and Split price) and in the MFA tab's `headers` from `GET /meta/tabs`, and it is never logged. CI's private scan knows only `PRIVATE_TERMS` (SETUP §5), so the names must be added there too; a one- or two-letter name standing alone is not caught by either scan (the whole headers are). Its validation errors say what is wrong without repeating the value. Code, docs and tests use the placeholders "First Last", "Partner Name" and "Friend One".
- **Authorization**: each user has a permission set (`read`, `write`, `admin`, `site_name`), checked per endpoint. `site_name` opens no endpoint: it only adds the private site name to `GET /me` (above), and `users:add` refuses it without `read`. Permissions don't imply each other (`write` alone doesn't grant `read`; everyone gets `read,write` today). The user record is loaded on every request, so revoking access takes effect immediately.
- **CSRF**: SameSite=Lax plus a required `X-Requested-With: budget-helper` header on every non-GET request.
- **Viewing raw email**: HTML is rendered in an `<iframe sandbox="">` (no `allow-*` at all: no scripts, an opaque origin, no forms, popups or top navigation; `referrerpolicy=no-referrer`) via `srcdoc`. The page given to it starts with a CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'`), so nothing loads from the network, remote images (tracking pixels) included. Before that, the HTML is rewritten on an inert copy (`DOMParser`), visiting every element and attribute: `href` in any namespace (SVG's `xlink:href` too), `target`, `ping`, `action`, `formaction` and `shadowrootmode` are dropped (a link's address is kept as a tooltip), so clicking a link does nothing (owner decision D3, Stage 7b); scripts, `<base>`, every `<meta>` (a `refresh` would navigate the frame), `<link>` (preconnect and dns-prefetch reach the network despite the CSP), `<template>` (the frame's parser would build a declarative shadow root the rewrite never saw), nested frames, plugins and SVG animation (`<set>` could add a link back) are removed. The result is parsed and rewritten a second time, so markup that only becomes an element when re-parsed is caught too. Plain-text and headers tabs are also available. The API returns the content as a JSON string, never as `text/html`.
- **Service credentials**:
  - Gmail: an OAuth refresh token for the budget inbox (`gmail.modify`).
  - Sheets: a service account with Editor access on **only** the budget spreadsheet (and a separate dev copy).
  - Anthropic: an API key (`ANTHROPIC_API_KEY`) of the dedicated `budget-helper` Console workspace, one key per environment, with an expiry (ADR-0027).
  - All are stored in SSM SecureString (AWS-managed key) on AWS, and in the gitignored `.env` (and `secrets/` for the service-account key file) locally. A private gitleaks rule is generated for the Anthropic key, as for the Google secrets.
  - **On AWS** (Stage 9a, ADR-0029): one parameter per config key under `/budget-helper/prod/<shared|api|sync>/`, written by `pnpm ssm:put` from `.env.aws`; the service-account key is stored as JSON (`GOOGLE_SERVICE_ACCOUNT_KEY_JSON`), never written to disk. Each Lambda's role reads only its own paths: the API Lambda never sees the AI key, the sync Lambda never sees the sign-in secrets. Lambda environment variables and the CloudFormation templates hold no secret or private value, except `ALARM_EMAIL` as the alarm emails' SNS subscription (a test checks the environments against the placement table). The AWS key (`budget-helper-prod`) and the session JWT secret differ from the local ones.
  - **Deploys** (Stage 9b, [ADR-0030](adr/0030-deploy-pipeline.md)): GitHub Actions holds no AWS key. A run the owner starts by hand on `main` gets short-lived credentials through GitHub's OIDC for one role, trusted only for `main` of this repository, which may only assume CDK's deploy and file-publishing roles (not its read-everything lookup role) and check that data migrations are recorded. Through CDK's bootstrap a deploy can change anything in the account, so whoever can put code on `main` controls it: today only the owner (accepted risk). The custom domain (`WEB_DOMAIN`) is private like `ALARM_EMAIL`: in `.env.aws`, repository secrets and the templates, never in git.
- **Data at rest**: DynamoDB and S3 server-side encryption (default). The S3 buckets block all public access; the web bucket is read only by CloudFront (OAC). Only the sync Lambda can write raw emails; the API Lambda can only read them.
- **The web app on AWS** is served with a Content-Security-Policy (`default-src 'self'`, no inline scripts, `frame-ancestors 'none'`, `object-src 'none'`), HSTS, `nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer` (`infra/src/web-headers.ts`). The HTTP API is throttled to 20 requests/s (burst 40).
- **Logging**: structured JSON lines (`jsonLogger`, which logs only the fields it is given; pino was dropped in Stage 9a, ADR-0029). Email bodies, prompts, row descriptions and partner identifiers are never logged; IDs and amounts are OK. The one exception is the signed-in email on sign-in events (above). The API logs each request's method, path (never the query string, which holds the sign-in code), status and duration; tokens, cookies and the code are never logged.
- **Repo hygiene**: `.env`, `secrets/` and `.gitleaks.private.toml` are gitignored. A generated private gitleaks config blocks the partner name, the partner tab title, configured card digits and account emails (pre-commit + CI).
- **Test fixtures** are synthetic or scrubbed with `pnpm fixtures:scrub` (replaces private values from `.env` with placeholders).

## 14. Cost model (AWS, steady state)

| Item | Expected monthly cost |
|---|---|
| Lambda (API + sync every 15 min ≈ 3k invocations) | $0, within the always-free tier |
| DynamoDB (on-demand, < 100 MB) | ~$0, within the always-free storage; request charges are cents |
| S3 raw email store (< 100 MB) | < $0.01 |
| API Gateway HTTP API (a few thousand requests) | ~$0.01 |
| CloudFront | $0 at this volume |
| EventBridge Scheduler | $0 at this volume |
| SSM Parameter Store (standard params, AWS-managed key) | $0 |
| Anthropic API (Haiku 5.5, ~300–600 calls × ~6k input + 1k output tokens, US-only) | about $0.40–0.80 (about $0.0012 per call); at most about $7 if the daily limit were hit every day, and never more than the $5/month workspace limit (§12). Billed by Anthropic, not AWS |
| CloudWatch Logs (30-day retention) | cents |
| Domain at Porkbun (DNS stays at Porkbun) | ~$10–15/year |
| ACM certificate for the domain (used by CloudFront) | $0 |
| GitHub Actions deploy runs (private repo, GitHub Free: 2,000 minutes/month included) | $0 at a few runs a week (about 5–10 minutes each) |

**Cost traps to avoid**: putting Lambdas in a VPC (needs a NAT gateway, ~$30+/mo), Secrets Manager ($0.40/secret/mo; use SSM SecureString), customer-managed KMS keys ($1/mo each), Route 53 hosted zone (unneeded with Porkbun DNS), unbounded log retention. An **AWS Budget alarm at $5** is made by hand (SETUP §4; not in CDK, owner decision Stage 9a). The HTTP API's public endpoint is throttled (20 requests/s), which bounds but doesn't remove the cost of a flood (roughly $100 a month if sustained; ADR-0029).

## 15. Open questions

| # | Question | Current assumption |
|---|---|---|
| Q1 | Are Venmo emails sent directly (not forwarded) to the budget inbox always from the partner's Venmo account? | No, not any more: since issue #13 both mailboxes auto-forward (Gmail auto-forwards carry `X-Forwarded-To` and keep the original `To:`), so the `To:` decides: one of `SELF_EMAILS` → the owner, anything else → `VENMO_DIRECT_OWNER=partner` (§7). Checked on stored suggestions: 3 direct copies to an owner address, 1 to another address, no manual forwards since. |
| Q2 | When the owner pays the partner (or a friend pays the partner), is it the mirror image of §8? | Yes, mirror image |
| Q3 | For the partner's reimbursement row, is Method `Venmo` and date = original row's date right? | Yes |
| Q4 | Zelle notifications (forwarded): same as Venmo reimbursements? | v1: no parser, so the AI fallback reads them. The owner's parsing rules (an AI judgment, not code) tell it to propose a row for the payer when the owner or partner pays, or the partner sends the owner money (the owner reduces their own row by hand: the fallback only appends), and to treat a friend's reimbursement as not budget-related, so it stays in Needs attention ("Add to budget" or by hand, §11). A Zelle parser like Venmo's is a possible follow-up; reimbursements by Zelle are rare (owner, Stage 5b) |
| Q5 | Card refunds/credits: negative row, or adjust the original? | v1: `needs_review` with a negative amount |
| Q6 | Should rule-ignored emails be auto-trashed? | **No** (owner decision, Stage 7b): every email is seen in the app and dismissed by hand; `AUTO_TRASH_IGNORED` was removed |
| Q7 | Period column rules (e.g. groceries → store name; subway → weekly range) | Written into the parsing rules text; learned from examples |

## 16. Decisions

See [docs/adr](adr/). Summary:
0002 serverless (no containers in prod) · 0003 DynamoDB · 0004 Zod + OpenAPI with Hono · 0005 poll Gmail history · 0006 deterministic parsers, then the AI · 0007 tab schemas in code · 0008 Google OIDC + allowlist + session cookie · 0009 private values outside git · 0010 message is the unit of processing · 0011 Vite SPA, not Next.js · 0012 Docker only for local dependencies · 0013 toolchain (Node 24, pnpm 12, TypeScript 6, lefthook, pinned gitleaks) · 0014 decoded, scrubbed parser fixtures · 0015 strict schema versions, upgraded by migrations · 0016 official Google clients behind a value-free error wrapper, raw Gmail messages decoded like the fixtures · 0017 appending to a full tab adds blank rows at the bottom first · 0018 store every budget-inbox email, not only allowlisted senders · 0019 Claude on Bedrock through Anthropic's Bedrock SDK, with structured outputs · 0020 publish inside the approve request; a crash is resumed by retry · 0021 shadcn/ui + Tailwind for the web app's components · 0022 e2e tests against an in-memory API, not the real wiring · 0023 one setting for what resolving an email does (none, label `processed`, trash) · 0024 a sparse index of the emails still waiting, and placeholders for emails sync gave up on · 0025 "Add to budget" from an email: a manual suggestion, written before the email, with a fixed ID · 0026 "Ask partner": a flag on a pending suggestion with a configurable label, no schema bump · 0027 Claude through Anthropic's API instead of Bedrock (US-only, API key in a dedicated workspace; supersedes 0019) · 0028 keep `label` on the real sheet and AWS; `trash` is opt-in; no dev-sheet week before the cut-over · 0029 AWS shape: two stacks, config from SSM per Lambda, start fresh · 0030 deploys run by hand from `main` through GitHub OIDC (no required reviewers on GitHub Free), a migration guard, and the custom domain with its own certificate stack · 0031 several rows from one suggestion: added at the end, removed only where no reimbursement follows, pick-row fills only the proposed payer row · 0032 the MFA money tab: each tab registers its own column range (A–H there), the owes headers come from private config, "Split price" writes plain numbers.
