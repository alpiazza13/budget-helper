# Every email reaches me

**In short:** I narrowed what the app may decide on its own. It may suggest, but every email that reaches the budget inbox is shown to me, and leaves my queue only when I dismiss it.

## Context
The app reads a dedicated budget inbox and turns alerts (card purchases, Venmo payments) into suggested spreadsheet rows for me to approve. The original design had three ways for an email to never reach me:
1. **An allowlist.** Only mail from known alert senders was stored. Everything else was dropped without a trace.
2. **"Ignored" emails.** Parsers marked some known emails as not budget-related, such as Venmo payment *requests* and monthly statements. These were stored but never shown.
3. **Emails sync gave up on.** A message that couldn't be fetched or stored after 3 runs over a day was skipped, so that one bad message couldn't block the sync forever. Afterwards it existed only as a log line.

## First pushback (Stage 5a): the allowlist
Claude proposed a special subject line for notes I email to myself, so that those would get through the allowlist. I wanted to go further:

> I kind of feel like all emails sent to the budget inbox should show up in the app, even if there is no suggestion. That way I can just confirm that there shouldn't be a suggestion and delete it. Otherwise I may miss something which should go in the budget, right?

The allowlist was there for privacy and to cut noise. But this is a dedicated inbox, so almost everything that lands there might matter to the budget. An allowlist also fails silently. If a bank changes its sender address, or my partner forwards a Zelle notification, the email just disappears.

**Result:** sync stores every inbox email. Anything no parser recognizes goes to a **Needs attention** list, where the AI may draft a row or I dismiss it ([ADR-0018](../adr/0018-store-every-inbox-email.md)). Account-security mail is stored and shown, but never sent to the AI.

## Second pushback (Stage 7b): "ignored" and given-up emails
While planning the review screens, Claude mentioned that ignored emails would have no screen. I objected:

> Wait, you're saying some emails will never be seen by me? That is not acceptable. Every email must be seen by me in the app, giving me the option to reject it. I can't trust the app to automatically decide any rejections or ignoring without me reviewing.

Claude then audited every path an email can take, and found two that still skipped me: emails the parsers ignored, and emails sync gave up on.

**Result:** a standing rule that every email reaching the inbox is seen in the app, and leaves Needs attention only when I dismiss it. To honor it:
- Needs attention got an "Ignored by the app" section (Stage 7b).
- Emails sync gives up on are now stored as content-free placeholders under "Couldn't be read" ([ADR-0024](../adr/0024-waiting-index-and-unreadable-emails.md)).
- Review of that work also found a real bug in the waiting list. Dismissed emails stayed in the database index it read, and DynamoDB applies filters after its page limit. So once about 250 dismissed emails sat ahead of a waiting one, a page could come back empty and the email never appeared. A sparse index that holds only waiting emails fixed this.

## Why it matters
For a financial record, a silent drop is the worst kind of failure, because nobody knows to look for it. Making the app send every case to a person costs a few clicks a week to dismiss newsletters. In return, "nothing is missing" is a property of the design rather than something I have to hope is true.

**Where it's recorded:** [ADR-0018](../adr/0018-store-every-inbox-email.md), [ADR-0024](../adr/0024-waiting-index-and-unreadable-emails.md); PRs [#9](https://github.com/alpiazza13/budget-helper/pull/9), [#18](https://github.com/alpiazza13/budget-helper/pull/18), [#21](https://github.com/alpiazza13/budget-helper/pull/21).
