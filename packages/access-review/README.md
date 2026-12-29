# @caisson-sh/access-review

Runs access reviews: a reviewer goes through a list of people and records "approve" or "revoke" for each, and every decision goes into an audit log you can check for later changes. For TypeScript apps on Postgres. It needs an audit log to write to, and [audit-worm](../audit-worm/README.md) is made for that.

## Install

```sh
npm install @caisson-sh/access-review @caisson-sh/audit-worm
npm install @electric-sql/pglite   # only for the example
```

Runs on a server (Node or Bun), not in a browser.

## Example

This runs as it is, with an in-process Postgres and a temporary folder in place of locked storage:

```ts
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  closeCampaign,
  createCsvMembershipSnapshotSource,
  openCampaign,
  recordDecision,
} from "@caisson-sh/access-review";
import { AuditChainStore, LocalArtifactStore } from "@caisson-sh/audit-worm";

const db = new PGlite();
await db.exec("CREATE ROLE app NOLOGIN");
for (const name of ["@caisson-sh/audit-worm", "@caisson-sh/access-review"]) {
  const sql = new URL("../src/migrations/", import.meta.resolve(name));
  for (const file of (await readdir(sql)).sort())
    await db.exec(await readFile(new URL(file, sql), "utf8"));
}

const store = new LocalArtifactStore(await mkdtemp(join(tmpdir(), "review-")));
let today = new Date("2026-01-01T00:00:00Z");
const now = () => today;
const deps = { db, chain: new AuditChainStore({ db, store, now }), now };

const accountId = randomUUID();
const people = createCsvMembershipSnapshotSource(
  "reviewee_id\nuser-1\nuser-2\nuser-3",
  "manager-9",
).read();
const review = await openCampaign(deps, {
  accountId,
  ...people,
  deadlineMs: 7 * 86_400_000,
});

const key = { accountId, campaignId: review.id };
await recordDecision(deps, {
  ...key,
  actorId: "manager-9",
  revieweeId: "user-1",
  decision: "approve",
});
await recordDecision(deps, {
  ...key,
  actorId: "manager-9",
  revieweeId: "user-2",
  decision: "revoke",
});
await closeCampaign(deps, key).catch((error: Error) =>
  console.log("too early:", error.message),
);

today = new Date("2026-01-09T00:00:00Z"); // the deadline has passed
const closed = await closeCampaign(deps, key);
console.log("nobody decided on:", closed.unresolved.join(", "));
await db.close();
```

Prints:

```text
too early: access-review campaign is neither complete nor past its deadline
nobody decided on: user-3
```

## What it gives you

- `openCampaign`: starts a review for one reviewer, with a fixed list of people and a deadline of at most one year. The reviewer cannot be on the list. `accountId` is the id of the customer whose data this is, not of a person under review, and must be a UUID.
- `recordDecision`: logs "approve" or "revoke" for one person. A later decision replaces an earlier one, and both stay in the log. `actorId` is the signed-in person. It throws if that is not the reviewer, for a person who is not on the list and for a closed review.
- `closeCampaign`: closes the review when everyone has a decision or the deadline has passed, and throws before that. People without a decision come back in `unresolved`. They do not count as approved.
- `createCsvMembershipSnapshotSource`, `createJsonMembershipSnapshotSource`, `createInMemoryMembershipSnapshotSource`: read the list of people and throw if it is empty, too long or has duplicates.
- `finishCampaignClose`: adds the closing entry if the log failed while a review closed.
- `scanCampaignDecisions`: the latest valid decision per person, from log entries you have loaded. Decisions after the closing entry or by someone else are listed apart.
- `defineCampaignOpenTask`, `defineCampaignCloseTask`, `enqueueCampaignOpen`, `enqueueCampaignClose`: the same steps as background jobs for [jobs](../jobs/README.md).

## What it does not do

- It does not remove anyone's access. "revoke" is a log entry. You make the change in your own system.
- It does not check the log for changes. `closeCampaign` counts the decisions it finds. Call `verify` on your `AuditChainStore` before you close a review and before you show it to an auditor.
- It does not sign anyone in. Pass the id from your checked session as `actorId`. `recordDecision` refuses anyone but the reviewer, and a reviewer who decides about themselves.
- It does not fetch lists of people from GitHub, Google or a sign-in service. You pass in CSV text, JSON text or an object. The CSV has one column with the header `reviewee_id`. A row with a comma or a quote throws.
- It has no screens, no reminders and no timer. You decide when a review opens, and you find reviews past their deadline and close them. If a job that opens a review runs twice, there can be two reviews.
- It does not write to Postgres and the log in one step. If the log fails while a review closes, the review stays closed in Postgres and the log has no closing entry: call `finishCampaignClose` to add it, from one place only.
- With more than one server, a decision made while another server closes the review can land after the closing entry. It does not count: `scanCampaignDecisions` lists it in `lateEntries`.
- The time of a decision is not part of the hash, so the log does not prove it. It is in the column `created_at`.
- It does not set up the database. Apply the SQL files in `src/migrations` of `@caisson-sh/audit-worm`, then those of this package, in order. `0002_access_review_campaign_immutable_close.sql` stops anyone from reopening a closed review. They expect a role named `app` that is not a superuser.
- The log is only as hard to change as its storage. `LocalArtifactStore` in the example is a test stand-in. [audit-worm](../audit-worm/README.md) says which lock to turn on.
- It helps you produce evidence that a review took place. It does not certify anything or make you compliant.

## Where it runs

- `@caisson-sh/access-review`: Node and Bun. It does not work in a browser bundle. It needs Postgres and an audit log with `append` and `load`, such as `AuditChainStore`. No peer dependencies.

## Status

Version 0.4.0, not released yet. npm has 0.3.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
