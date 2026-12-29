# Changelog of @caisson-sh/ai-meter

## 1.2.0 (not released yet)

- Fix parallel `reserve` calls all passing while one of them reaches a hard spend cap. Affected: accounts with
  a cap and several calls at the same moment, which could go over it by one hold for each database
  connection. `reserve` now looks at the cap after its turn on the wallet has come. New in
  `@caisson-sh/credits`: `lockWallet`.

  What to do: nothing.

- Fix the `Tokens` total of `UsageChart` counting cached input tokens twice. Credits and cost were right.

  What to do: nothing.

- Fix the in-memory store of `checkDedupGate` mixing two accounts when an account id or scope contains `:`
  (account `org:team`, scope `chat` and account `org`, scope `team:chat`): one account could be shown the
  call id of the other.

  What to do: nothing.

- Fix `reconcile` giving unused credits of a hold back as a new grant that lasted 12 more months: every
  app that uses `ai-meter` with expiring credits is affected. The credits now go back into the purchase they
  came from and keep its expiry. `reconcile` also no longer gives back more than the hold took. New in
  `@caisson-sh/credits`: `returnDebit`, which does this for any `feature_debit`.

  What to do: nothing, no database change. Credits returned before this version keep the later expiry.

- Fix a spend cap with the unit `micro_usd` being stored and never applied. Affected: accounts with such a
  `spend_policy` row, whose spending had no limit. It is now counted in real provider cost, next to a cap in
  `credits`, and stops new calls the same way.

  What to do: check your `micro_usd` rows before you update, they take effect now. The highest limit is
  2,147,483,647 (about 2,147 US dollars for each window). Counting starts with the update.

- Fix a call being free when it was repeated under the `callId` of a failed call whose credits had been given
  back. Affected: apps that try again with the same `callId` after a provider error, also through `ai-kit`.
  `reserve` now throws `ConflictError` before the provider is called. It also no longer holds credits under an
  id that is already settled, for example one first used with the customer's own key: nothing gave them back.

  What to do: use a new `callId` for every try. A repeat after a crash, with the hold still open, works as before.

- Fix a repeated `reserve` with the same `callId` and a larger estimate reporting the new estimate instead
  of what is held, so that `reconcile` counted the difference as a refund. Affected: apps that repeat a
  `callId` with a longer prompt or output limit. `reserve` now reports the first hold, and `reconcile` goes
  by the hold in the ledger. New in `@caisson-sh/credits`: `readDebit`.

  What to do: nothing. A `reconcile` without an earlier `reserve` is now charged in full.

- Let a caller see that a `callId` is used up: `reserve` now returns `settled`. A repeat under a settled id,
  also one that failed and was refunded, holds nothing and is never charged, so calling the provider again
  was free for the customer. Affected: apps that repeat a `callId` after a failure or a finished call.

  What to do: if `settled` is true, do not call the provider. Try again with a new `callId`.

- Fix a call being free and unrecorded when it cost more than the balance and `reserve` and `reconcile` ran in
  one `withTenant`, as older examples showed. The error undid the hold too, so this could be repeated
  without limit. `reconcile` now takes what the balance has, writes the usage row and returns the rest as
  `unpaidCredits`. `readDebit` in `@caisson-sh/credits` now also returns `uncommitted`.

  What to do: run `reserve` and `reconcile` in two `withTenant` calls, with the provider call between them.
  There a balance that is too low still throws, and the hold stays.

- Comments inside the exported SQL text (`CREDIT_SCHEMA_SQL`, `AI_METER_SCHEMA_SQL`,
  `PROMPT_REGISTRY_SCHEMA_SQL`) no longer name internal documents. The tables are the same.

  What to do: nothing, unless a migration runner of yours checksums this text on every start. Then keep the
  text you have already applied in a file of your own.

Earlier versions: see the changelog inside the package on npm.
