# ADR-0031: Several rows from one suggestion, added at the end

- Status: accepted
- Date: 2026-12-07

## Context
One email often needs more than one budget row (issue #39): a card purchase split between Groceries and Household, or a dinner split between the owner's and the partner's tabs. The server already accepted and published any number of operations; only the editor held to one rule from Stage 7a: it never adds or removes operations (except the first row of a suggestion with none). That rule protects reimbursements. Edits keep each adjust's picked row **by position** (`withStoredRowRefs`): the server copies the stored `rowRef` of the operation at the same index into the edited one, because only pick-row may set a row (from the sheet, owner decision D2). Removing an operation before an adjust would shift the adjust to a new index, where it would lose its row or take another adjust's.

Pick-row had a second positional assumption: for a self↔partner reimbursement it copied the original row's details into every append on the other spending tab, meaning the payer's provisional row. A row the user added on that tab would have been overwritten.

## Decision
- **"+ Add row"** on every pending suggestion (for users with `write`) adds a row **at the end**. It copies the last row to add (date, description, category, method, period; from a calcio row only the date and period) and leaves the **tab and price blank** (owner decision), so a split across the two tabs can't silently keep the first tab or double the amount. Approve stays blocked until both are filled in.
- **Remove** is offered on a row to add only if it isn't the last row left and **no adjust comes after it** (owner decision). Adjusts are never added or removed. So no adjust ever changes position, and `withStoredRowRefs` stays correct without change. To drop everything, Reject.
- **Pick-row** copies the original's details only into an append that sync proposed at the same position (`aiOperations[i]` is an append on the same tab), never into a row added in the editor.
- A split of a card purchase or a plain Venmo payment shows **"Rows total $X · email amount $Y"**, amber when they differ, and **never blocks** (owner decision): a split may leave part out on purpose.
- No API, contract or schema change.

## Alternatives considered
- **Blank new row**: more typing for every split. **Copy the whole row**: easy to approve twice the amount.
- **Remove only rows added in this session**: a saved row could never be removed again. **Remove anything**: needs adjusts identified by ID rather than position (a contract change) for no real gain.
- **Block Approve until the rows add up**: gets in the way of legitimate partial splits.
- **Mark the provisional append** (a flag on the operation) instead of comparing with `aiOperations`: a contract change. The positional rule has one known limit: if the user removes the provisional row and adds one on the same tab in its place, pick-row fills the new row like the provisional one (keeping its method and price). It is visible before Approve, and rare.

## Consequences
- Each split row is published like any append (its own row, its own no-double-append check) and, for a card purchase, remembered under the merchant, so the next suggestion for that merchant sees both rows as examples. For that, the Memory sort key gains a ULID suffix (`<at>#<suggestionId>#<ulid>`): two rows of one suggestion written in the same millisecond used to share a key, and the second overwrote the first. No migration: older items keep their key and sort the same.
- Any later change that inserts operations before an adjust, or reorders them, must revisit `withStoredRowRefs` and pick-row.
