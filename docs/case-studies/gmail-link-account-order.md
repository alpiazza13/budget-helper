# The Gmail link and browser account order

**In short:** testing by hand before merging caught a link that couldn't work, and I asked whether it relied on something unstable. We tested the fix in my browser before changing any code.

## Context
Each email in the app has an **Open in Gmail** link to that message in the budget inbox. Like many people, I'm signed into several Google accounts in one browser. The first version built the link with `authuser=<budget inbox address>`, which is meant to select the account by address.

## What happened
During verification the link opened my *personal* inbox instead. I noticed that Gmail's own URLs (`/mail/u/0/`, `/mail/u/2/`) number the accounts, and asked:

> Before you change anything, let's test that what you are going to change will work. And also, is this reliant on the "order" of the accounts in my browser? That seems unstable. Hopefully nothing else in the app relies on this?

Claude confirmed both concerns. Gmail ignored `authuser` and fell back to account 0. The `u/N` numbers follow the order you signed in to each account in that browser, so hard-coding one would break on another machine, or after signing out and back in.

## How we fixed it
We tested candidate URLs in my browser before writing any code. Putting the address where the number goes (`/mail/u/<address>/…`) didn't work. Google's account chooser did, opening the budget inbox at the right message whatever the account order:

```
https://accounts.google.com/AccountChooser?Email=<budget inbox address>&continue=https://mail.google.com/mail/u/<budget inbox address>/%23all/<message id>
```

The app gets the address from the API, which reads it from the server's config. Claude also searched every file and confirmed that nothing else depended on account order.

## Why it matters
The unit tests passed, because they checked the string the code built. Only opening the link in a real browser with several accounts showed that Gmail ignores the parameter. Asking "what is this relying on?" turned a one-line fix into the right one, and testing the candidates first meant we changed the code once.

**Where it's recorded:** [IMPLEMENTATION_PLAN](../IMPLEMENTATION_PLAN.md) ("Fixes and enhancements before Stage 8", item 3, Q3); PR [#21](https://github.com/alpiazza13/budget-helper/pull/21).
