# @caisson-sh/jobs

One way to define and start background jobs in TypeScript, with drivers for pg-boss, BullMQ, Trigger.dev and Inngest, and an in-memory queue for tests.

## Install

```sh
npm install @caisson-sh/jobs zod
```

Runs on a server (Node or Bun), not in a browser.

## Example

```ts
import { z } from "zod";
import { createInMemoryQueue, defineTask } from "@caisson-sh/jobs";

const sendReceipt = defineTask(
  "send-receipt",
  z.strictObject({ orderId: z.string() }),
  async ({ orderId }) => {
    console.log("receipt for", orderId);
  },
);

// Runs each job at once, in this process. Use it in tests.
const queue = createInMemoryQueue([sendReceipt]);

const once = { idempotencyKey: "receipt-A1" };
await queue.enqueue("send-receipt", { orderId: "A1" }, once);
await queue.enqueue("send-receipt", { orderId: "A1" }, once); // ignored

try {
  await queue.enqueue("send-receipt", { order: "A1" });
} catch (error) {
  console.log("rejected:", error instanceof Error ? error.message : error);
}
```

Prints:

```text
receipt for A1
rejected: Validation failed
```

The same task on Postgres, with pg-boss:

```ts
import { z } from "zod";
import { createPgBossJobQueue, defineTask } from "@caisson-sh/jobs";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

const sendReceipt = defineTask(
  "send-receipt",
  z.strictObject({ orderId: z.string() }),
  async ({ orderId }) => console.log("receipt for", orderId),
);

const queue = createPgBossJobQueue([sendReceipt], { connectionString });
await queue.work("send-receipt"); // start a worker in this process
await queue.enqueue("send-receipt", { orderId: "A1" });
process.once("SIGTERM", () => void queue.stop());
```

## What it gives you

- `defineTask`: a job name, a [zod](https://www.npmjs.com/package/zod) schema and a handler. Bad data and unknown names throw before anything is queued.
- `JobQueue`: the type your code depends on. It has one method, `enqueue`, and every driver has it.
- `createInMemoryQueue`, `createPgBossJobQueue`, `createBullMqJobQueue`, `createTriggerJobQueue`, `createInngestJobQueue`: the drivers.
- `withAdvisoryXactLock`: runs a "check, then enqueue" step under a Postgres lock, so two workers do not do it at the same time. Call it inside an open transaction, for example in `withTenant` from [tenancy-rls](../tenancy-rls/README.md). Without one, the lock ends at once.
- The pg-boss and BullMQ queues also have `schedule` for cron times. Wrong data throws at once, and so does a `key` with other signs than letters, digits and `_`, `-`, `.`, `/`.

What happens to a failed or repeated job depends on the driver:

| Driver      | Job fails                                      | Same `idempotencyKey`                                                | Same `singletonKey`                   |
| ----------- | ---------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------- |
| In memory   | `enqueue` throws, no retry                     | Ignored, even if the first run failed                                | Ignored while the first runs          |
| pg-boss     | Two more tries by default, then kept as failed | Ignored while the old job is stored, by default 7 days after it ends | No effect                             |
| BullMQ      | No retry, kept as failed                       | Ignored while the old job is in Redis, also a failed one             | Ignored while the first waits or runs |
| Trigger.dev | Your Trigger.dev retry settings                | Passed on, and Trigger.dev decides what counts as a repeat           | No effect                             |
| Inngest     | Inngest's default retries                      | Sent as the event id, and Inngest decides what counts as a repeat    | `enqueue` throws                      |

On pg-boss, `singletonKey` has no effect on the queues this package creates. Two jobs with the same key can wait and run at the same time, so make your handler safe for that. For a repeat of the same job use `idempotencyKey`. Do not give the queue the policy `exclusive` for this: jobs without a key then count as one, and the second is dropped without an error.

## What it does not do

- It does not promise that a job runs only once. A retry or a crashed worker can run a handler again, so make handlers safe to repeat.
- It does not stop a slow job. On pg-boss a try may take 15 minutes. After that it counts as failed and the next try starts, while the first may still be running. Split long jobs or raise `expireInSeconds`.
- It has no settings for retries, time limits, delays or priorities. On pg-boss, create the queue with your own settings before the first use. For BullMQ, pass your own `queueFactory`.
- It does not tell you about failures, except on pg-boss with the `alerting` option. Elsewhere, read `getQueueState` (in memory, pg-boss and BullMQ) or the service's own dashboard.
- It does not queue a job inside your database transaction. If your data is saved and `enqueue` then fails, there is no job.
- `work` starts a worker only on pg-boss and BullMQ. Trigger.dev runs the tasks you deploy there. For Inngest, you serve `client.funcs` with an Inngest handler. Keep the client in cloud mode on any public address, because Inngest does not check request signatures in dev mode.
- The data is checked before queueing and again before the handler. Your transforms run once, before the handler. On pg-boss, BullMQ and Inngest the data travels as JSON: `z.date()` throws when you queue, `z.coerce.date()` works. Trigger.dev keeps dates.
- The BullMQ driver does not delete finished jobs, so Redis grows until you clean it.

## Where it runs

- `@caisson-sh/jobs`: Node and Bun. pg-boss 12 asks for Node 22.12 or newer.
- All four queue libraries are installed with it.
- pg-boss needs Postgres and creates its own tables. BullMQ needs Redis and a connection with `maxRetriesPerRequest: null` for workers. Trigger.dev and Inngest need an account or your own server.

## Status

Version 0.8.0, not released yet. npm has 0.7.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
