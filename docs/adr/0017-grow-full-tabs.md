# ADR-0017: Appending to a full tab adds blank rows at the bottom first

- Status: accepted
- Date: 2026-11-22

## Context
A tab's grid has a fixed number of rows. The app writes each new row right after the last date in column A (DESIGN §10). When a tab has no blank rows left, that row is past the grid, and Sheets refuses both reading it (`writeRow`'s empty-row check) and writing it (`400 INVALID_ARGUMENT`; found by the Stage 4 live test). The dev copy's spending tab had about 280 blank rows left, so this happens every few hundred approvals. Today the owner adds rows by hand when typing past the end.

## Decision
When the target row is past the grid, `SheetsAdapter.writeRow` first adds the missing blank rows at the bottom (`batchUpdate` → `appendDimension`, at most `MAX_GROW_ROWS` = 10, normally 1), then writes A–F as usual. A 400 for a row **inside** the grid is still an error, and a gap of more than 10 rows is refused: it means the next row was computed wrongly. CLAUDE.md rule 6 now names this as the one allowed structural change.

## Alternatives considered
- **Refuse with "tab is full: add rows, then Retry"**: never changes the tab's structure, but turns a routine moment into a failed publish every few hundred rows.
- **`values.append`**: grows the grid automatically, but it picks its own target row from the table it detects, which the summary formulas to the right confuse. DESIGN §10 rules it out.

## Consequences
- Approvals never stall on a full tab, and no existing cell changes.
- A column that relies on a formula **copied down row by row** (e.g. Parent Category in H, if it isn't an `ARRAYFORMULA` or whole-column formula) won't have it in the added row. Adding rows by hand has the same effect.
- The service account needs Editor (it already has it) to change the grid.
