# @caisson-sh/retention-runner

Runs your own delete functions for one person across all your data stores, keeps going when one fails, and hands you one record of what happened. For TypeScript apps that must handle erasure requests.

## Install

```sh
npm install @caisson-sh/retention-runner @caisson-sh/jobs
```

Runs on a server (Node or Bun), not in a browser. For a browser there is `@caisson-sh/retention-runner/browser`, without the queue functions. You need [jobs](../jobs/README.md) only for the second example.

## Example

```ts
import {
  createCaptureAuditSink,
  createCascadeDbTarget,
  createObjectStorageTarget,
  runErasure,
} from "@caisson-sh/retention-runner";

// Stand-ins for a database and a file store. The delete code is always yours.
const orders = new Map([
  ["person-7", 3],
  ["person-8", 1],
]);
const database = createCascadeDbTarget({
  client: { cascadeDelete: async (subjectId) => void orders.delete(subjectId) },
});
const files = createObjectStorageTarget({
  client: {
    purge: () => Promise.reject(new Error("file store not reachable")),
  },
});
const log = createCaptureAuditSink(); // in memory, for the demo

const run = await runErasure(
  { subjectId: "person-7", tenantId: "tenant-a", reason: "ccpa_request" },
  [database, files],
  log,
);

console.log("orders left for:", [...orders.keys()].join(", "));
for (const r of run.results)
  console.log(r.target, r.ok ? "ok" : `FAILED: ${r.error}`);
console.log("log rows:", log.rows.length);
```

Prints:

```text
orders left for: person-8
cascade-db-delete ok
object-storage-purge FAILED: erasure target failed
log rows: 1
```

A rehearsal through a job queue. The capture target deletes nothing and only remembers what it was asked to erase:

```ts
import { createInMemoryQueue } from "@caisson-sh/jobs";
import {
  createCaptureAuditSink,
  createCaptureTarget,
  defineRetentionTask,
  enqueueAutoSweep,
} from "@caisson-sh/retention-runner";

const target = createCaptureTarget("rehearsal");
const sink = createCaptureAuditSink();
const queue = createInMemoryQueue([
  defineRetentionTask({ targets: [target], sink }),
]);

// Your scheduler calls this for each person who is due.
await enqueueAutoSweep(queue, { tenantId: "tenant-a", subjectId: "person-9" });
console.log(
  "asked to erase:",
  target.erased.map((e) => e.subjectId).join(", "),
);
```

Prints:

```text
asked to erase: person-9
```

## What it gives you

- `runErasure`: calls every target, catches each error, then writes one log row. A bad request throws before any target runs.
- `ErasureTarget`, `RetentionAuditSink`: the shapes of your own targets, `erase(subjectId, tenantId)`, and log writer, `record(row)`.
- `createObjectStorageTarget`, `createCascadeDbTarget`, `createOrphanSweepTarget`: named wrappers around a function you pass. They contain no delete code.
- `createCaptureTarget`, `createCaptureAuditSink`: in-memory stand-ins for tests and rehearsals.
- `defineRetentionTask`, `enqueueAutoSweep`: a queue task that erases one person, and the call that queues it.

## What it does not do

- It helps you carry out and record erasure. It does not certify or make you compliant. It does not check who is asking, legal holds or backups. The only accepted reasons are `auto_90d`, `ccpa_request` and `operator_manual`.

**Deleting**

- There is no dry run mode. With real targets, `runErasure` deletes at once and cannot undo it. A rehearsal shows the ids, not the rows or files a real target would delete.
- `ok: true` means your function did not throw, not that data is gone. An empty target list throws.
- All targets start together. If one needs data that another deletes, such as file names, put both steps in one target. There is no timeout.

**Recording**

- A failed target does not make `runErasure` throw. Check `results` yourself. They say that a target failed, not why: log the reason in your delete function. The queue task writes its row and then fails, so the queue can run it again: make your delete functions safe to repeat.
- The row is written last. If `record` throws, the data is already deleted and there is no row.
- The row keeps the subject id, tenant id, reason, time, and each target's result and error text. Use ids that are not names or emails, and keep personal data out of error messages.
- No Postgres writer is included. The SQL for a `retention_audit` table is in `src/migrations`. Create a database role named `app`, run the three files once in order, and write the insert yourself, with the setting `app.current_account` set to the tenant id. `app` can add and read that tenant's rows, not change them. A database admin still can.

**Scheduling**

- Nothing runs on its own, and nothing checks an age, despite the name `auto_90d`. You decide who is due, and your scheduler calls `enqueueAutoSweep`.
- `enqueueAutoSweep` asks the queue to skip a second job for the same person. The pg-boss queue (as set up by `jobs`) and the Trigger.dev queue do not, so make your delete functions safe to run twice. With the Inngest queue the call throws.

## Where it runs

- `@caisson-sh/retention-runner`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/retention-runner/browser`: also browsers.

## Status

Version 0.3.0, not released yet. npm has 0.2.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
