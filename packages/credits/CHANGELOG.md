# Changelog of @caisson-sh/credits

## 0.7.0 (not released yet)

- Fix parallel `reserve` calls all passing while one of them reaches a hard spend cap. Affected: accounts with
  a cap and several calls at the same moment, which could go over it by one hold for each database
  connection. `reserve` now looks at the cap after its turn on the wallet has come. New in
  `@caisson-sh/credits`: `lockWallet`.

  What to do: nothing.

- Fix `reconcile` giving unused credits of a hold back as a new grant that lasted 12 more months: every
  app that uses `ai-meter` with expiring credits is affected. The credits now go back into the purchase they
  came from and keep its expiry. `reconcile` also no longer gives back more than the hold took. New in
  `@caisson-sh/credits`: `returnDebit`, which does this for any `feature_debit`.

  What to do: nothing, no database change. Credits returned before this version keep the later expiry.

- Fix a repeated `reserve` with the same `callId` and a larger estimate reporting the new estimate instead
  of what is held, so that `reconcile` counted the difference as a refund. Affected: apps that repeat a
  `callId` with a longer prompt or output limit. `reserve` now reports the first hold, and `reconcile` goes
  by the hold in the ledger. New in `@caisson-sh/credits`: `readDebit`.

  What to do: nothing. A `reconcile` without an earlier `reserve` is now charged in full.

- Fix a call being free and unrecorded when it cost more than the balance and `reserve` and `reconcile` ran in
  one `withTenant`, as older examples showed. The error undid the hold too, so this could be repeated
  without limit. `reconcile` now takes what the balance has, writes the usage row and returns the rest as
  `unpaidCredits`. `readDebit` in `@caisson-sh/credits` now also returns `uncommitted`.

  What to do: run `reserve` and `reconcile` in two `withTenant` calls, with the provider call between them.
  There a balance that is too low still throws, and the hold stays.

- Fix a refund that found an empty wallet leaving no record: the same refund sent again later took credits
  from a newer purchase. Affected: every app that calls `clawback` more than once for the same refund, for
  example on repeated webhooks.

  What to do: apply the new `CREDIT_ZERO_CLAWBACK_MIGRATION_SQL` before you update. Without it, a refund of
  fully spent credits throws. `getLedger` can now return a `refund_clawback` entry with amount 0.
  To go back to an older version, run `CREDIT_ZERO_CLAWBACK_ROLLBACK_SQL` as the owner of the table.

- Fix a `debit` that reuses the `idempotencyKey` of a `grant` (or the other way round) being reported as
  already done, without taking anything. Affected: apps that use one key, such as an order id, for both.

  What to do: use a different key for each kind of operation. The reuse now throws `ValidationError`.

- Fix `getLedger` returning entries with the same time in a random order, so a use could stand before the
  purchase that paid for it. Entries of one instant now come as additions, then deductions, then entries of
  amount 0, and by id within each.

  What to do: nothing.

- Fix the expiry sweep taking credits from another purchase after a refund. Affected: every app that uses
  `clawback` and `sweepExpiredGrants` on the same accounts. `clawback` now records which grants the credits
  came from, and the sweep never removes credits that have not expired.

  What to do: nothing, no database change. Accounts refunded with an older version are safe from now on.
  Credits already lost are not given back.

- Fix a refused `debit` leaving its entry in the history when the `InsufficientCreditsError` is caught
  inside `withTenant`: the next call with the same key then reported "already done" and was free. All checks
  now run before anything is written.

  What to do: nothing. To find old entries, compare the sum of an account's history with its balance.

- Comments inside the exported SQL text (`CREDIT_SCHEMA_SQL`, `AI_METER_SCHEMA_SQL`,
  `PROMPT_REGISTRY_SCHEMA_SQL`) no longer name internal documents. The tables are the same.

  What to do: nothing, unless a migration runner of yours checksums this text on every start. Then keep the
  text you have already applied in a file of your own.

Earlier versions: see the changelog inside the package on npm.
