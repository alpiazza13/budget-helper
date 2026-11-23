# ADR-0017: Appending to a full tab adds blank rows at the bottom first

- Status: accepted
- Date: 2026-11-22

## Context
A tab's grid has a fixed number of rows. The app writes each new row right after the last date in column A (DESIGN §10). When a tab has no blank rows left, that row is past the grid, and Sheets refuses both reading it (`writeRow`'s empty-row check) and writing it (`400 INVALID_ARGUMENT`; found by the Stage 4 live test). The dev copy's spending tab had about 280 blank rows left, so this happens every few hundred approvals. Today the owner adds rows by hand when typing past the end.

## Decision
When the target row is past the grid, `SheetsAdapter.writeRow` first adds the missing blank rows at the bottom, then writes A–F as usual. It uses `batchUpdate` → `insertDimension` at the very end with `inheritFromBefore: true`, so the new rows copy the last row's formatting and validation (currency Price, date format, dropdowns; checked by the live test). At most `MAX_GROW_ROWS` = 10 rows are added, normally 1. Only a `400 INVALID_ARGUMENT` for a row **beyond** the grid triggers this. Any other error, or a 400 inside the grid, is still an error, and a gap of more than 10 rows is refused: it means the next row was computed wrongly. CLAUDE.md rule 6 now names this as the one allowed structural change.

## Alternatives considered
- **Refuse with "tab is full: add rows, then Retry"**: never changes the tab's structure, but turns a routine moment into a failed publish every few hundred rows.
- **`values.append`**: grows the grid automatically, but it picks its own target row from the table it detects, which the summary formulas to the right confuse. DESIGN §10 rules it out.
- **`appendDimension`**: also adds rows at the end, but doesn't copy the last row's formatting.

## Consequences
- Approvals never stall on a full tab, and no existing cell changes.
- **Totals with a fixed range** (e.g. `SUM(E2:E4003)`) won't include a row added past their end, which is a silently wrong total. Whole-column ranges (`E2:E`) or `ARRAYFORMULA` don't have this problem. It's the same when adding rows by hand, but now it happens without anyone looking. Checked by the owner (2026-11-23): the calcio tab's totals use whole-column ranges, and the spending and partner tabs hold only entries, no totals, so this doesn't apply today. Keep it in mind if a fixed-range total is ever added to a data tab.
- A column that relies on a formula **copied down row by row** (e.g. Parent Category in H, if it isn't an `ARRAYFORMULA` or whole-column formula) won't have it in the added row. Adding rows by hand has the same effect. Checked by the owner (2026-11-23): after adding rows by hand, the existing formulas still worked, so this doesn't apply to the current sheet.
- The service account needs Editor (it already has it) to change the grid.
