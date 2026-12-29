# @caisson-sh/compliance

A kit for collecting audit evidence in a TypeScript app that keeps many customers in one Postgres database. It has lists of security controls (single requirements, such as "access is limited"), builds and signs evidence packs, and logs when support staff act for a customer.

**This package or [compliance-core](../compliance-core/README.md)?** Install this one if you are not sure. It re-exports all of `compliance-core`, so you do not need both.

|                                                                                 | `compliance` | `compliance-core`       |
| ------------------------------------------------------------------------------- | ------------ | ----------------------- |
| Checks, evidence packs, OSCAL export (a NIST file format for security controls) | yes          | yes                     |
| Control lists for SOC 2, HIPAA and the EU AI Act                                | yes          | no                      |
| Signing and checking packs                                                      | yes          | no                      |
| Postgres helpers: encryption per tenant, SQL files, support sessions            | yes          | no                      |
| Works in a browser                                                              | no           | yes, through `/browser` |

## Install

```sh
npm install @caisson-sh/compliance
```

Runs on a server (Node or Bun), not in a browser. For browsers there is `@caisson-sh/compliance-core/browser`.

## Example

Build a pack from the result of one check, sign it, then change it:

```ts
import { randomBytes } from "node:crypto";
import {
  Ed25519Signer,
  generateEvidencePack,
  passResult,
  signEvidencePack,
  soc2Tsc,
  verifyEvidenceSignature,
} from "@caisson-sh/compliance";

const control = soc2Tsc.controls.find((c) => c.id === "ACCESS-CONTROL.LOGICAL");
if (!control) throw new Error("control not found");

const evidence = passResult({
  collectorId: "my-app.access-review",
  controlId: control.id,
  title: "Quarterly access review",
  summary: "12 of 12 accounts reviewed",
  facts: { reviewed: 12, total: 12 },
  manualSlots: [],
});
const pack = generateEvidencePack({
  tenantId: "tenant-a",
  framework: { id: soc2Tsc.id, title: soc2Tsc.title, version: soc2Tsc.version },
  chainAnchor: { length: 1, tipHash: "a".repeat(64) }, // take this from your audit log
  controls: [{ ...control, controlId: control.id, evidence: [evidence] }],
  crosswalkRollup: { cells: [] },
  now: new Date(),
});

const signer = new Ed25519Signer("evidence-key-1", randomBytes(32)); // demo key
const trustedKey = Buffer.from(await signer.publicKey()).toString("hex");
const signature = await signEvidencePack(signer, pack.manifest);
console.log(
  "as signed:",
  await verifyEvidenceSignature(pack.manifest, signature, trustedKey),
);

const changed = { ...pack.manifest, tenantId: "tenant-b" };
console.log(
  "after a change:",
  await verifyEvidenceSignature(changed, signature, trustedKey),
);
```

Prints:

```text
as signed: true
after a change: false
```

## What it gives you

- `soc2Tsc`, `hipaaSecurity`, `euAiAct`: control lists. `defineControl` and `defineFramework` make your own.
- `generateEvidencePack`: a ZIP with the findings per control. If any check you pass in is `unresolved`, it throws `EvidencePackBlockedError` and builds nothing.
- `Ed25519Signer`, `signEvidencePack`, `verifyEvidenceSignature`: sign a pack and check it later.
- `assembleOscalEvidenceBundle`: `manifest.json`, its signature and the OSCAL files, as a map of file names to text that you write to disk.
- `withTenantCrypto`: one database transaction in which the row access and the encryption key belong to the same tenant (one customer).
- `assembleComplianceMigrations`: the SQL files of field-crypto, audit-worm and this package, in the right order.
- `beginImpersonation`, `withImpersonation`, `recordImpersonatedAction`, `endImpersonation`: support sessions of at most 8 hours, with a required reason and two log entries per step. They need tenant ids that are UUIDs and an `AuditChainStore` from [audit-worm](../audit-worm/README.md).

## What it does not do

- It does not look at your systems or notice controls you leave out. You collect the facts and choose the controls. A pack with one control says "1 of 1 controls evidence-ready".
- "Evidence-ready" does not mean a control is met. It means none of the checks you passed in failed. One passing check is enough. An empty required attachment counts as a gap. [compliance-core](../compliance-core/README.md) lists more limits.
- It does not sign the OSCAL files. The signature covers `manifest.json` only, so a change to `sar.json` or `poam.json` goes unnoticed. Compare them with the manifest.
- It does not know whose key signed a pack. Pass the key you expect to `verifyEvidenceSignature` as the third argument, as in the example.
- It does not contain the official framework texts. The control lists are this project's own wording with references such as `CC6.1`.
- It does not store the audit log or your keys. Set up [audit-worm](../audit-worm/README.md), where you must turn on the storage lock, and [field-crypto](../field-crypto/README.md), where you must keep the master key safe.
- It does not run the SQL files. Apply them once each, in order, with a role named `app` that is not a superuser. `0003_impersonation_session_immutable_end.sql` stops anyone from reopening an ended session. The function reads them from `node_modules`, so call it from a script, not from a bundled server file.
- It does not decide who may start a support session, and `withImpersonation` does not log your queries. Check the person first and call `recordImpersonatedAction` for each step. The reason and the id of the person stay in the log for good, so keep personal data out of them.
- It helps you produce evidence. It does not certify anything, it does not make you compliant, and nothing in it is legal advice.

## Where it runs

- `@caisson-sh/compliance`: Node and Bun. It does not work in a browser bundle. Packs and signing need no service. Tenant encryption and support sessions need Postgres. No peer dependencies.

## Status

Version 3.0.0, not released yet. npm has 2.0.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
