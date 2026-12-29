# @caisson-sh/audit-worm

An audit log that lets you check whether someone changed it afterwards. Entries sit in Postgres, each linked to the one before by a SHA-256 hash, and every entry also writes a small checkpoint file to write-once storage. For TypeScript apps that keep many customers in one database.

## Install

```sh
npm install @caisson-sh/audit-worm
npm install @electric-sql/pglite   # only for the first example
```

Runs on a server (Node or Bun), not in a browser. For browsers there are React components in `@caisson-sh/audit-worm/ui`.

## Example

This runs as it is, with an in-process Postgres and a temporary folder in place of cloud storage:

```ts
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { AuditChainStore, LocalArtifactStore } from "@caisson-sh/audit-worm";

const db = new PGlite();
await db.exec("CREATE ROLE app NOLOGIN");
const sql = new URL(
  "../src/migrations/",
  import.meta.resolve("@caisson-sh/audit-worm"),
);
for (const file of (await readdir(sql)).sort()) {
  await db.exec(await readFile(new URL(file, sql), "utf8"));
}

const folder = await mkdtemp(join(tmpdir(), "audit-"));
const log = new AuditChainStore({ db, store: new LocalArtifactStore(folder) });

const tenant = randomUUID();
await log.append(tenant, { action: "invoice.approved", by: "user-1" });
await log.append(tenant, { action: "invoice.paid", by: "user-2" });
console.log("untouched:", (await log.verify(tenant)).valid);

// A database administrator deletes the last entry.
await db.exec("DELETE FROM audit_chain_entry WHERE seq = 1");
console.log("after the delete:", (await log.verify(tenant)).valid);
await db.close();
```

Prints:

```text
untouched: true
after the delete: false
```

For real use, give it a storage that can lock files. On S3 the two lock modes look like this (needs `@aws-sdk/client-s3` and a bucket created with Object Lock):

```ts
import { S3Client } from "@aws-sdk/client-s3";
import {
  COMPLIANCE_ACKNOWLEDGEMENT,
  irreversibleComplianceOptIn,
  S3ArtifactStore,
} from "@caisson-sh/audit-worm";

const client = new S3Client({ region: "us-east-1" });
const bucket = "example-audit-log";

// GOVERNANCE, the default: people with a special permission can still delete.
export const governance = new S3ArtifactStore({ client, bucket });

// COMPLIANCE: nobody can delete before the date. Throws unless NODE_ENV is "production".
export function compliance() {
  const acknowledgement = COMPLIANCE_ACKNOWLEDGEMENT;
  const complianceOptIn = irreversibleComplianceOptIn({
    bucket,
    acknowledgement,
    deployment: "production",
  });
  return new S3ArtifactStore({
    client,
    bucket,
    mode: "COMPLIANCE",
    complianceOptIn,
  });
}
```

## What it gives you

- `AuditChainStore`: `append`, `load` and `verify` for one tenant (one customer's data). The tenant id must be a UUID. `verify` finds changed, reordered and deleted entries by comparing the table with the checkpoint in storage. Numbers are compared as JavaScript reads them, so write ids and amounts of more than 15 digits as strings.
- `S3ArtifactStore`, `GcsArtifactStore`, `AzureBlobArtifactStore`, `R2ArtifactStore`: write-once file storage. A second `put` to a key that exists throws `ArtifactExistsError`. `extendRetention` only accepts a later date. On R2 it cannot extend a lock, because the bucket's lock rule decides.
- `escalateRetention`: extends a lock, or moves an S3 file to COMPLIANCE, and logs that change.
- `LockedVersionStore`: a version history you can add to but not edit.
- `Ed25519AnchorSigner`, `verifyAnchorSignature`: sign checkpoints with your key and check them later.
- `TsaAnchorLog`, `runAnchorCheckpoint`, `verifyExternal`: have an outside service confirm when a checkpoint existed. It receives a hash, not your data.
- `ChainViewer`, `ProofPanel` (from `/ui`): React views of the log.

## What it does not do

You must turn on the storage lock yourself, and most locks can be lifted by someone with enough rights:

| Storage                    | You turn on                                                             | Checked by the code          | Who can delete early                        |
| -------------------------- | ----------------------------------------------------------------------- | ---------------------------- | ------------------------------------------- |
| S3, `GOVERNANCE` (default) | Object Lock on the bucket                                               | not at start                 | anyone with `s3:BypassGovernanceRetention`  |
| S3, `COMPLIANCE`           | Object Lock on the bucket                                               | not at start                 | nobody, unless the AWS account is closed    |
| Google Cloud               | object retention on the bucket                                          | `create()` throws without it | anyone allowed to override `Unlocked`       |
| Azure Blob                 | version-level immutability on the container                             | `create()` throws without it | anyone allowed to change `Unlocked`         |
| Cloudflare R2              | a bucket lock rule that lasts longer than your retention, or has no end | `create()` and every `put`   | anyone who can edit the bucket's lock rules |
| `LocalArtifactStore`       | nothing, it is for tests                                                | nothing                      | anyone                                      |

- It does not set up the database. Apply the files in `src/migrations` in order. They expect a role named `app` that is not a superuser.
- `AuditChainStore` does not accept a retention under 6 years: it throws. The default is 7. A direct `put` takes any date.
- It does not repair a failed write by itself. The checkpoint is saved just before the database commit. If that commit fails, `verify` reports the log as broken until you append the same payload again. Any other payload throws `ConflictError`, so keep the payload until `append` succeeds. On R2 this needs a lock rule that lasts longer than your retention, or has no end. Test your setup with `GOVERNANCE` before you choose `COMPLIANCE`.
- Your app needs read access to the storage, not only write access. `append` compares the last entry with its checkpoint and throws `ConflictError` if the log was changed.
- Long logs get slow: `append` and `verify` read all of the tenant's entries every time.
- It does not stop someone who can change both the database and the storage, even in COMPLIANCE mode: a log forged that way passes `verify`. Give these two rights to different people.
- `verify` does not look at signatures. If you sign checkpoints, check the newest one with `verifyAnchorSignature`: it finds a forged log, but not one whose newest entries were removed together with their checkpoints.
- `verify` does not check that the storage lock is on.
- `verifyExternal` runs `verify` and then checks only the newest checkpoint. It needs to know whom you trust: `trustAnchors` (the root certificates of your time-stamping service) for a timestamp, `trustedRoot` (the Sigstore list of public logs and their keys) for a Rekor receipt. Without them it says `verified: false`. Keep the keys of retired logs as long as you keep their receipts.
- A failed request to a time-stamping service is sent again on the next run, one to a public log never. You schedule these jobs and create their table with `ANCHOR_OUTBOX_SCHEMA_SQL`.
- It helps you produce evidence. It does not certify anything or make you compliant, and its 6-year minimum is not legal advice.

## Where it runs

- `@caisson-sh/audit-worm`: Node and Bun. It does not work in a browser bundle. It needs Postgres and one storage from the table.
- `@caisson-sh/audit-worm/ui`: browsers. It ships as TypeScript source, so your bundler must compile it. Install `react`, `react-dom`, `@caisson-sh/ui` and `@caisson-sh/ui-pro` as well.

## Status

Version 3.0.1, not released yet. npm has 3.0.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
