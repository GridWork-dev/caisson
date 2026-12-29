# @caisson-sh/credits

Prepaid credits for an app that charges by use: customers buy credits, each action takes some, and an action is refused when there are not enough. Balances and history live in your Postgres database.

## Install

```sh
npm install @caisson-sh/credits @caisson-sh/kernel @caisson-sh/tenancy-rls
npm install @electric-sql/pglite # only for the example
```

Runs on a server (Node or Bun), not in a browser; `@caisson-sh/credits/browser` has only the spending arithmetic.

## Example

```ts
import { PGlite } from "@electric-sql/pglite";
import * as credits from "@caisson-sh/credits";
import { InsufficientCreditsError, asCredits } from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";

const db = new PGlite(); // Postgres inside this process, for the demo
await db.exec("CREATE ROLE app NOLOGIN;");
await db.exec(credits.CREDIT_SCHEMA_SQL); // all six, in this order
await db.exec(credits.CREDIT_ROUNDING_MIGRATION_SQL);
await db.exec(credits.CREDIT_LINE_ITEM_MIGRATION_SQL);
await db.exec(credits.CREDIT_EXPIRY_MIGRATION_SQL);
await db.exec(credits.GRANT_CONSUMPTION_MIGRATION_SQL);
await db.exec(credits.CREDIT_ZERO_CLAWBACK_MIGRATION_SQL);

const accountId = "acct_a";
const buy = (amount: number, sourceEventId: string) =>
  withTenant(db, accountId, (tx) =>
    credits.grant(tx, {
      accountId,
      amount: asCredits(amount),
      eventType: "purchase",
      sourceEventId,
    }),
  );
const spend = (amount: number, idempotencyKey: string) =>
  withTenant(db, accountId, (tx) =>
    credits.debit(tx, {
      accountId,
      amount: asCredits(amount),
      eventType: "ai_feature_debit",
      idempotencyKey,
    }),
  );

console.log("after buying 100:", (await buy(100, "evt_1")).balance);
console.log("same purchase again:", (await buy(100, "evt_1")).balance);
console.log("after spending 30:", (await spend(30, "job-1")).balance);
try {
  await spend(500, "job-2");
} catch (error) {
  if (error instanceof InsufficientCreditsError)
    console.log("spending 500: refused,", error.httpStatus);
}
await db.close();
```

Prints:

```text
after buying 100: 100
same purchase again: 100
after spending 30: 70
spending 500: refused, 402
```

## What it gives you

- `grant`: adds credits. `debit`: takes credits before you do the paid work, oldest unexpired credits first, or throws `InsufficientCreditsError`.
- `spendableBalance`: what the customer can spend now. `balance` also counts expired credits that are not cleaned up yet.
- `getLedger`: every change to an account, oldest first. Changes of the same moment come as additions, then deductions, then entries of amount 0, and by id within each.
- `clawback`: takes credits back after a refund, at most what is left. The balance does not go below zero.
- `outstandingClaw`, `lineCreditLedger`: how much of a purchase, or of one line in it, is still to be taken back.
- `sweepExpiredGrants`, `expiringSoon`, `sweepExpiryNotices`: remove expired credits, show what expires soon, and send one notice for each batch of credits through your own email function.
- `defineCreditExpirySweepTask`, `defineCreditExpiryNoticeTask`: the same as background tasks for [jobs](../jobs/README.md).

## What it does not do

**Repeated calls**

- Each `grant` or `debit` needs one id: `sourceEventId` (from a payment provider) or `idempotencyKey` (your own). A repeat changes nothing and returns `idempotent: true`. Check that value before you do paid work a second time.
- It compares only the id, not the amount. A key used for a grant is refused for a debit, and the other way round. A `sourceEventId` counts once per event type across all accounts.

**Refunds and expiry**

- `clawback` takes from the whole balance, also from credits of another purchase. The same refund sent again changes nothing.
- Credits expire after 12 months unless you pass `expiresAt`. Expired credits cannot be spent, also without a cleanup. `sweepExpiredGrants` only takes them off `balance`, and you schedule it.
- A refund of a purchase that expired unused takes the credits from another purchase.
- If one notice email fails, the ones sent before it in the same run are sent again next time.

**Money and database**

- Credits are whole numbers, up to 2,147,483,647 per amount and balance. A credit has no price here: you decide what it costs and convert money yourself. It does not take payments.
- The kinds of use are a fixed list. `feature_debit` accepts only the names in `registry-schema`, and you cannot add your own.
- You create a database role named `app` and apply all six SQL texts. If one is missing, some calls throw.
- This package only adds rows to the history. The `app` role may still change or delete them, so other code in your app can.

## Where it runs

- `@caisson-sh/credits`: Node and Bun, with Postgres. It does not work in a browser bundle. See [tenancy-rls](../tenancy-rls/README.md) for `withTenant`, which hides other customers' rows.
- `@caisson-sh/credits/browser`: also browsers. `planFifoDebit` shows which credits a debit would use, plus the lists of event types. It reads no balance.

## Status

Version 0.7.0, not released yet. npm has 0.6.4, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
