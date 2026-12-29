# Changelog of @caisson-sh/audit-worm

## 3.0.1 (not released yet)

- Error texts no longer contain internal decision numbers. Nothing else changed in the code.

## 3.0.0

Major release with security fixes. **Run `verify` for every tenant before you update.**

### BREAKING

- **`append` checks the log first.** Before, someone who could change the database could rewrite entries, and after the next ordinary `append` the changed log passed `verify` again. Now `append` compares the last entry with its stored checkpoint and throws `ConflictError` if they differ. Affected: everyone. What to do: give your app **read access to the storage**, not only write access. A log that is already broken takes no new entry: restore its rows from a backup. If you moved the checkpoints, use the storage that holds them. If rows were added without `append`, remove them and add them with `append`. Without a backup, keep the old table and storage as evidence and start a new log with an empty table and an empty storage.
- **Checking a Rekor receipt needs `trustedRoot`.** Before, the check used the key inside the receipt, so anyone could make a receipt that passed. What to do: pass the same Sigstore trusted root JSON that `RekorAnchorLog` takes, as `trustedRoot` to `verifyExternal` or as the third argument of `verifyRekorReceipt`. Keep the keys of retired logs in it. Without it the answer is `verified: false`.
- **Checking a timestamp needs `trustAnchors`.** Before, a timestamp that someone made themselves passed as `verified: true`. What to do: pass the root certificates of your time-stamping service, as DER bytes and not as PEM text. Without them the answer is `verified: false`. `chainValidated` is now there only when `verified` is `true`, so check `verified`, not `chainValidated === false`.

  ```ts
  import { X509Certificate } from "node:crypto";
  import { readFile } from "node:fs/promises";
  import { verifyExternal } from "@caisson-sh/audit-worm";

  const root = new X509Certificate(await readFile("tsa-root.pem"));
  const result = await verifyExternal(tenantId, {
    store,
    reader: log, // your AuditChainStore
    target, // the one you give to runAnchorCheckpoint
    trustAnchors: [root.raw],
    // and receiptVersions, if you pass it today
  });
  if (!result.verified) console.log(result.reason);
  ```

- **`verifyExternal` checks the entries too.** Before, a log with a cut end and forged entries was reported as verified. It now runs `verify` first. What to do: pass your `AuditChainStore` as `reader`. A reader of your own needs `verify(accountId: string): Promise<{ valid: boolean; brokenAt: number | null }>`.
- **A second `insertVersion` without `supersedesId` throws `ConflictError`.** Before, it was saved, and after that the current version of the document could not be read.

### Fixed

- `verify` missed a deleted last entry when the person who deleted it also changed one more row in the same database. What to do: update and run `verify` again.
- Any document signed by an accepted certificate passed as a timestamp, and the date shown in a receipt was not compared with the signed date.
- After a failed database commit, the tenant's log refused every new entry for good. What to do: append the same payload again. Keep it until `append` succeeds. Three limits. If the commit worked and only its answer was lost, the second try writes a second entry, so put an id of your own into the payload. A signer of your own must give the same signature for the same data, as Ed25519 does. On Cloudflare R2 it works only when the bucket's lock rule lasts longer than your retention, or has no end.
- On Azure almost every first `append` failed, because Azure stores dates without milliseconds.
- `verify` reported a break when an entry was being added at the same moment. It now waits for it.
- After one failed request to a time-stamping service, the job reported success forever without a timestamp. It now asks again on the next run. For a public log the job fails with `needs_reconcile` instead, because a second entry could never be removed. Look at the log and settle it by hand.
- `ProofPanel` showed the proof of another row as "Verified". Without a pinned key it now says that no signature was checked.

### Known limit

Someone who can write to both the database and the storage can still forge a log that passes `verify`, because `verify` does not look at your signatures. Give these two rights to different people. If you sign checkpoints, `verifyAnchorSignature` finds a forged log. It does not find a log whose newest entries were removed together with their checkpoints.

```ts
import { verifyAnchorSignature } from "@caisson-sh/audit-worm";

const newest = (await log.load(tenantId)).length - 1;
const proof = await log.getRowProof(tenantId, newest);
const genuine =
  (await log.verify(tenantId)).valid &&
  "anchorForRow" in proof &&
  verifyAnchorSignature(proof.anchorForRow, publicKey, tenantId); // a KeyObject, from your settings
```

Earlier versions: see the changelog inside the package on npm.
