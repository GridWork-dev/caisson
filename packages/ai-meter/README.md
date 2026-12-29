# @caisson-sh/ai-meter

Charges customers for AI model calls in prepaid credits: it takes an estimate before the call and corrects it after. For TypeScript apps with many customers in one Postgres database. The balance itself lives in [credits](../credits/README.md).

## Install

```sh
npm install @caisson-sh/ai-meter
# used by the example
npm install @caisson-sh/credits @caisson-sh/kernel @caisson-sh/tenancy-rls @electric-sql/pglite
```

The main entry runs on a server (Node or Bun), not in a browser. For browsers there is `@caisson-sh/ai-meter/browser`, with prices and estimates only.

## Example

No model is called here. The usage numbers stand in for what a provider would report. [PGlite](https://www.npmjs.com/package/@electric-sql/pglite) is a Postgres that runs inside your process.

```ts
import { PGlite } from "@electric-sql/pglite";
import { AI_METER_SCHEMA_SQL, reconcile, reserve } from "@caisson-sh/ai-meter";
import * as credits from "@caisson-sh/credits";
import { asCredits } from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";

const db = new PGlite();
await db.exec("CREATE ROLE app NOLOGIN");
await db.exec(credits.CREDIT_SCHEMA_SQL);
await db.exec(credits.CREDIT_ROUNDING_MIGRATION_SQL);
await db.exec(credits.CREDIT_EXPIRY_MIGRATION_SQL);
await db.exec(credits.GRANT_CONSUMPTION_MIGRATION_SQL);
await db.exec(AI_METER_SCHEMA_SQL);
await db.exec(`INSERT INTO spend_policy (account_id, scope, unit, window_granularity, hard_limit)
  VALUES ('acct-1', 'account', 'credits', 'day', 3)`);

const accountId = "acct-1";
const model = {
  accountId,
  provider: "openai",
  model: "gpt-4o-mini",
  lane: "chat",
};
const messages = [{ role: "user", content: "Write a story about rain." }];
const usage = { inputTokens: 8, cachedInputTokens: 0, outputTokens: 900 };
await withTenant(db, accountId, (tx) =>
  credits.grant(tx, {
    accountId,
    amount: asCredits(100),
    eventType: "purchase",
    sourceEventId: "order-1",
  }),
);

for (const callId of ["call-1", "call-2", "call-3"]) {
  try {
    const held = await withTenant(db, accountId, (tx) =>
      reserve(tx, { ...model, callId, messages, maxOutputTokens: 2000 }),
    );
    // Call the model here, outside the transaction.
    const { reservedCredits, windowKey } = held;
    const paid = await withTenant(db, accountId, (tx) =>
      reconcile(tx, { ...model, callId, reservedCredits, windowKey, usage }),
    );
    console.log(
      callId,
      "held",
      reservedCredits,
      "paid",
      paid.actualCredits,
      "spent",
      paid.spent,
    );
  } catch (error) {
    console.log(callId, (error as Error).message);
  }
}
await db.close();
```

Prints:

```text
call-1 held 2 paid 1 spent 1
call-2 held 2 paid 1 spent 2
call-3 Spend cap reached: circuit breaker open
```

The cap is 3 credits. The hold for `call-2` reached it, so `call-3` is refused, although only 2 were spent.

## What it gives you

- `reserve`: takes the estimated credits before the call. It throws `InsufficientCreditsError` if the balance is too low and `SpendCapError` if the cap has been reached. Nothing is taken then.
- `reconcile`: after the call, refunds or charges the difference and writes one `usage_event` row.
- `readBreaker`, `tripBreaker`, `resetBreaker`: read, block and unblock an account's calls.
- `BUNDLED_PRICE_BOOK`, `parsePriceBook`: the small built-in price list, and a check for your own.
- `computeCost`, `estimateCost`, `estimateUsage`: the arithmetic alone, without a database.
- `checkDedupGate`: tells you that a prompt is nearly the same as a recent one. It compares all messages together: pass only the new user message, or different questions behind one long system prompt count as the same. The only store included, `createInMemoryDedupStore`, keeps the last 200 per customer and scope in memory and is empty after a restart.
- `AI_METER_SCHEMA_SQL`: the four tables, with row-level security (Postgres rules that hide other customers' rows).
- `UsageChart` from `@caisson-sh/ai-meter/ui`: a React chart of usage rows you pass in.

## What it does not do

**Prices**

- The built-in list is dated 2026-07-06 and does not update itself. It has five models: `openai/gpt-4o-mini`, `openai/text-embedding-3-small`, `anthropic/claude-3-5-haiku`, `anthropic/claude-sonnet-4.5` and `google/gemini-1.5-flash`. Every other name throws `ConfigError`, also Anthropic's own spelling `claude-sonnet-4-5`. Pass your own list as `config.priceBook`. It replaces this one.
- It knows three prices per model: input, cached input and output. Cache writes, images, tools and long-prompt surcharges have none.
- Each call is rounded up to a whole credit. One credit is 0.001 US dollars unless you set `config.conversion`.

**Spend cap**

- There is no cap until you insert a `spend_policy` row yourself.
- The call that reaches the cap still runs, and so do calls already under way. Only later `reserve` calls throw.
- It counts holds, so it can trip early. Neither a refund nor a new day or month lifts it, only `resetBreaker` does. If the total is still over the cap, the next call passes and trips it again.
- Calls with `keySource: "tenant"` (the customer's own provider key) take no credits and count toward the cap only when settled.
- Use the unit `credits` or `micro_usd` (provider cost, at most 2,147 dollars for each window) and the scope `account`, or the one you set in `config.scope`. A row with another unit or scope is ignored without an error. Windows are `day` and `month` in UTC. Any other word means one total that never resets.

**Charging**

- Input is estimated at four characters per token. If the real cost is higher and the balance cannot cover it, `reconcile` throws, writes no usage row, and the hold stays. If `reserve` ran in the same transaction, it takes what the balance has and returns the rest as `unpaidCredits`. Nothing cleans up old holds, for example after a crash.
- Use a new `callId` for every try. A repeat after a failed and refunded call throws `ConflictError`. If `reserve` returns `settled: true`, do not call the model.

## Where it runs

- `@caisson-sh/ai-meter`: Node and Bun. It needs Postgres, a role named `app` that is not a superuser, and the SQL from the example, in that order.
- `@caisson-sh/ai-meter/browser`: also browsers.
- `@caisson-sh/ai-meter/ui`: browsers and server rendering. It ships as TypeScript source, so your build must compile it. It needs `react`, `react-dom` and [ui](../ui/README.md).

## Status

Version 1.2.0, not released yet. npm has 1.1.4, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
