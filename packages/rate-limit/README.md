# @caisson-sh/rate-limit

Two ways to stop one caller from making too many requests to your server: a limit per IP address kept in memory, and a limit per account kept in Postgres.

Which one you need depends on how many server processes you run. The memory limit counts in each process separately. The Postgres limit is one count for all processes that use the same database.

## Install

```sh
npm install @caisson-sh/rate-limit
npm install @caisson-sh/kernel @electric-sql/pglite # for the second example
```

Runs on a server (Node or Bun), not in a browser.

## Example

Per IP address, in memory. Two limiters stand for two server processes:

```ts
import { TokenBucketLimiter, clientIp } from "@caisson-sh/rate-limit";

const startProcess = () =>
  new TokenBucketLimiter<"login">({
    perIp: { login: { capacity: 2, windowMs: 60_000 } }, // 2 per minute for each address
    global: { login: { capacity: 1_000, windowMs: 60_000 } }, // for all addresses together
    maxEntries: 50_000,
  });
const request = new Request("https://app.example/login", {
  headers: { "x-real-ip": "203.0.113.7" },
});

const a = startProcess();
const b = startProcess();
for (const [name, limiter] of [
  ["A", a],
  ["A", a],
  ["A", a],
  ["B", b],
] as const) {
  const allowed =
    limiter.check("login", clientIp(request)).allowed &&
    limiter.checkGlobal("login").allowed;
  console.log(`process ${name}: ${allowed ? "allowed" : "refused"}`);
}
```

Process A refuses its third call. Process B still allows the same address, because it has its own count.

Per account, in Postgres. Both processes share one count:

```ts
import { PGlite } from "@electric-sql/pglite";
import { RateLimitError } from "@caisson-sh/kernel";
import {
  RATE_LIMIT_SCHEMA_SQL,
  createRateLimitHook,
} from "@caisson-sh/rate-limit";

const db = new PGlite(); // Postgres inside this process, for the demo
await db.exec("CREATE ROLE app NOLOGIN;");
await db.exec(RATE_LIMIT_SCHEMA_SQL);

const config = { capacity: 2, refillAmount: 2, refillIntervalMs: 60_000 };
const onStoreError = (error: unknown) =>
  console.error("limit not checked:", error);
const a = createRateLimitHook({ db, config, onStoreError });
const b = createRateLimitHook({ db, config, onStoreError });
for (const [name, check] of [
  ["A", a],
  ["B", b],
  ["A", a],
] as const) {
  try {
    await check("acct_a");
    console.log(`process ${name}: allowed`);
  } catch (error) {
    if (error instanceof RateLimitError)
      console.log(`process ${name}: refused, ${error.httpStatus}`);
  }
}
await db.close();
```

The third call is refused with status 429, although process A has made only two.

## What it gives you

- `TokenBucketLimiter`: the memory limit. `check` counts one address, `checkGlobal` counts all of them together. Both return `allowed` and `retryAfterSec`.
- `clientIp`: reads the address from the `X-Real-IP` header.
- `createRateLimitHook`: the Postgres limit as one function. It throws `RateLimitError` (HTTP status 429, with `retryAfterMs` in `details`) when the account is over its limit.
- `checkRateLimit`: the same count inside your own transaction. It returns the decision and does not throw when the limit is reached.
- `setAccountRateLimit`: a different limit for one account. It also refills it.
- `RATE_LIMIT_SCHEMA_SQL`, `DEFAULT_RATE_LIMIT`: the table, and the default of 120 calls per minute.
- `createRateLimitedMcpServer`: an [mcp-server](../mcp-server/README.md) with the Postgres limit switched on.

## What it does not do

- The memory limit is not shared. With four processes, one address can get four times the limit. A restart sets all counts back.
- The memory limit forgets single addresses under a flood. Above `maxEntries` addresses it drops the oldest counts, and those start again from zero. The count for `checkGlobal` stays. Set `maxEntries` above the number of addresses you expect in one window, but not far above: once it is full, each new address makes it walk through all entries.
- The memory limit counts each full address. With IPv6 one caller can usually change address for every request, so cut IPv6 addresses to their first 64 bits before `check`.
- `checkGlobal` counts every call you give it. Call `check` first, as above, so that one refused address does not use up the limit for everyone.
- The Postgres limit does not always protect you when the database fails. If no connection can be opened in time, because the pool is full or the database is slow, it refuses the call with `RateLimitError` (429), also for callers under their limit. On any other database error, a missing table or an empty account id, it lets the call through. It tells you only through `onStoreError`. Without that function you get no sign.
- Neither limit is smooth. A caller can use the full limit at the end of one time window and again at the start of the next, so up to twice the limit in a short time.
- `clientIp` trusts `X-Real-IP` and nothing else. Your proxy must set and overwrite it. If the header is missing, all callers share one count named `unknown`. If callers can reach your server without the proxy, they can fake it.
- `config` takes whole numbers from 1 to 2,147,483,647 and throws `ConfigError` for anything else. It counts only for an account's first call. After that the limit is stored in the table, so use `setAccountRateLimit` to change it.
- The time comes from each server's own clock, not from the database. Keep the clocks in step.
- With `checkRateLimit`, a rollback gives the call back, and other calls of that account wait until your transaction ends.
- It does not check who the caller is. Give it an account id from a verified sign-in.

## Where it runs

- `@caisson-sh/rate-limit`: Node and Bun. It does not work in a browser bundle.
- `TokenBucketLimiter` needs no service. The account limit needs Postgres, a database role named `app` and the SQL above, which you apply. See [tenancy-rls](../tenancy-rls/README.md) to connect a `pg` pool. It does not use Redis.

## Status

Version 0.3.1, not released yet. npm has 0.3.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
