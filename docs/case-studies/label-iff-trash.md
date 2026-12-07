# Label if and only if it would trash

**In short:** I asked for a reversible way to handle finished emails, with a strict guarantee. The app must label an email in exactly the situations where it would otherwise trash it, so that switching modes later is safe. Later I decided not to trash at all.

## Context
Once an email's suggestion is approved, rejected or dismissed, the app "resolves" the email in Gmail. That was a yes/no setting, `GMAIL_TRASH_ENABLED`: trash it, or do nothing. Before running against my real inbox, I wanted something in between:

> Instead of just having a boolean trashing on/off variable, can we have it pick between trashing, marking as read and labeling 'processed', and doing nothing? I think initially I want the app to just mark as read and add a 'processed' label, and then later change it to trash instead. (It must label and mark read in the same exact situations as it would trash, so that when I switch the env variable I can be confident that it will trash if and only if it would have labeled and marked read previously.)

The parenthetical was the important part. Several code paths resolved emails: linking a duplicate Venmo copy during sync, publishing or rejecting a suggestion, and dismissing an email. If each one read the setting itself, a single mistake would break the guarantee, and I'd only find out after switching to trash.

## What we built
- **One setting:** `GMAIL_RESOLVE_ACTION = none | label | trash` replaced the boolean. A leftover `GMAIL_TRASH_ENABLED` is refused with a clear message instead of being silently ignored, since an old `true` would otherwise quietly stop trashing.
- **One decision point.** Every caller decides *whether* an email is done exactly as before, then calls `resolve()`. Only the Gmail adapter reads the setting. The invariant holds by construction, not just because the tests pass.
- **A test across all modes.** It runs every resolve situation in all three modes and checks that the same messages reach `resolve()`.
- **"Resolved" is one structured field,** `resolved: { at, action }`. It replaced `trashedAt`, using a migration rather than a second field next to the old one. An email labeled earlier isn't trashed after a switch. The one exception is a rare Dismiss retry that spans the switch, which ADR-0023 records.
- **`label` is one Gmail call** that adds the label and marks the email read, so an email is never left half done.

## Later: skipping trash entirely (Stage 8)
Before the cut-over to the real sheet, I checked the guarantee once more: is there really no difference between the modes except what happens in Gmail? Since there wasn't, I decided to stay on `label` for good. Gmail keeps its copy (trash deletes it permanently after 30 days), and the app's "Open in Gmail" link keeps working. Filtering on read or unread already shows only what's waiting. `trash` stays supported as an opt-in, because it's built and tested.

## Why it matters
The request was a migration-safety property: make a future config change provably safe before relying on it. The design put the guarantee into the code's structure, with a single point of control and a single stored field, instead of in tests or careful habits. That's also why dropping `trash` later took no code at all.

**Where it's recorded:** [ADR-0023](../adr/0023-resolve-action.md), [ADR-0028](../adr/0028-keep-label-trash-opt-in.md); PRs [#20](https://github.com/alpiazza13/budget-helper/pull/20), [#35](https://github.com/alpiazza13/budget-helper/pull/35).
