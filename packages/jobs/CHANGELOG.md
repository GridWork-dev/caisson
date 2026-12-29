# Changelog of @caisson-sh/jobs

## 0.8.0 (not released yet)

- The Trigger.dev driver dropped the idempotency key, so a repeated `enqueue` started the job again. The key now counts for the task in its environment, whichever run sends it. Affected: everyone on Trigger.dev who passes a key. **What to do: check your keys. A key used again within 30 days starts no new run, unless the first run failed.** Use a new key for each job you want to run.
- A task can have several schedules, told apart by `key`. Before, the second replaced the first. A key may contain letters, digits and `_`, `-`, `.`, `/`. What to do if you give an existing schedule a key: first remove the one without a key, with `unschedule(name)` of pg-boss or `removeJobScheduler(name)` of BullMQ, or both will run.
- Data is checked against the schema before a job or a schedule is saved. Transformations in the schema run once, in the worker. What to do: a pg-boss task that expects `null` now needs `null` passed to `schedule`. On pg-boss, BullMQ and Inngest a schema with `z.date()` now throws when you queue the job. Before, the job failed later in the worker. Use `z.coerce.date()`.
- After a failed start, the pg-boss queue tries again with the next call. Before, it stayed broken until the process was restarted.
- Require `@trigger.dev/sdk` 4.8.3 or newer, which fixes published security advisories. The README now warns that Inngest checks request signatures only in cloud mode.

## 0.7.6

No change in the code. This version uses the fixed `@caisson-sh/kernel` and `@caisson-sh/tenancy-rls`.

### What to do

- Update together with the other `@caisson-sh` packages, so that only one version of the kernel is installed.

Earlier versions: see the changelog inside the package on npm.
