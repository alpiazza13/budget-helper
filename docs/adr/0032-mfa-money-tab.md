# ADR-0032: The MFA money tab: rows to A–H, owes headers from private config

- Status: accepted
- Date: 2026-12-07

## Context
Issue #40: the budget spreadsheet has an "mfa money" tab (also in the dev copy) for money shared with two other people. Its table is columns A–H: Item · Date · Price · Who Paid · three "<name> owes <name>" amounts · notes. The owner wants to add rows to it from a suggestion in the editor, either as well as the Spending row or instead of it.

Two rules stood in the way:
- CLAUDE.md rule 6 limited every sheet write to columns A–F, and the header check compared A–F with a fixed registry. This tab's table needs A–H.
- Columns E–G's headers name real people (the owner and two others). Names may not be written into tracked files (CLAUDE.md rule 1, the CI private scan), so they can't sit in the tab registry like the other headers.

The most common row splits the price three ways: the payer is owed a third by each of the other two, and the third column stays blank. Typing those amounts by hand is error-prone.

## Decision
- **Each tab has its own registered column range** (owner decision D2 = a). The registry (`TABS` in `packages/domain/src/tabs.ts`) gives each tab `columns`, `lastColumn` and `width`: A–F for Spending, the partner's tab and calcio, A–H for mfa_money. Every read, header check, "row is empty" check and write uses the tab's range, and `writeRow` refuses a row of another width. `writeCell` (adjusts, spending tabs only) stays A–F. CLAUDE.md rule 6 now reads "the tab's registered columns".
- **The owes headers come from config**: `MFA_MONEY_OWES_HEADERS`, a JSON array of row 1's E, F, G headers exactly as they appear, in order. It is a private key (generated gitleaks rules cover the headers and the names in them; tests use placeholder names). From it the app derives the three people, each column's debtor and creditor, and the default payer (the person owed in two columns). The header check compares A–H with `Item, Date, Price, Who Paid, <the three>, notes`. `TAB_MFA_MONEY_TITLE` names the tab. Both keys are required (D4 = a).
- **The editor** offers "MFA money" as a tab. Who Paid picks one of the three people (default: the default payer) or takes another name. **Split price** fills the owes amounts for the people ticked (all three by default): each share is the price divided by the number ticked, rounded toward zero to the cent, and the payer absorbs what's left. Each ticked person other than the payer owes the payer a share, in the column linking the two: positive if it reads "<debtor> owes <payer>", negative if it reads the other way. The other columns are left blank. The app writes plain numbers, never formulas, and dates as M/D/YYYY.
- **MFA rows are left out of the "Rows total vs email amount" check** (D3): they either repeat money already on a spending tab or move it off the budget. No AI proposals, duplicate warnings or merchant memory for them (D5).
- The owes headers reach the browser only in the sync status, for signed-in users, to label the fields and drive the split. They are never logged.

## Alternatives considered
- **Write only A–F and leave the rest to the owner**: the owes amounts are the point of the tab.
- **A–H for every tab**: would let a bug write G–H of a spending tab, where formula columns live (DESIGN §2 non-goals).
- **Headers in the registry with placeholders, real names as overrides**: two sources of truth; a renamed header would pass review in code but fail at runtime.
- **Configure the three names and derive the headers**: the owner would have to get the order and wording right for the header check to pass. Copying row 1 as it is can't go wrong that way.
- **Write `=C2/3`-style formulas**: the formulas break if the price is edited in the sheet in some ways, and no other cell the app writes is a formula. Plain numbers, like every other amount.

## Consequences
- A release with this change needs both keys in SSM (`pnpm ssm:put`) just before the deploy: the new code refuses to start without them, and the old code refuses SSM parameters it doesn't know, so a cold start of the old code in between fails (DEPLOY "Releasing").
- Renaming one of the people in the sheet means updating `MFA_MONEY_OWES_HEADERS` (and regenerating the private gitleaks rules); until then, publishing to the tab fails with `schema_mismatch: mfa_money`, like any header change.
- Any future tab wider than A–F registers its own range the same way; spending-only logic checks `isSpendingAppend`, so it never runs on such a tab by accident.
