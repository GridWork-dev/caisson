# @caisson-sh/compliance-core

Turns the results of your own security checks into an evidence pack: one ZIP file an auditor can read, with a finding for each control (one security requirement, such as "access is limited"). For TypeScript developers who prepare for a SOC 2, HIPAA or similar review.

**This package or [compliance](../compliance/README.md)?** Install `@caisson-sh/compliance` if you are not sure. It contains everything here, plus the lists of controls, signing, and helpers for an app on Postgres. Install `@caisson-sh/compliance-core` alone if you only want to build packs, or if you need it in a browser.

## Install

```sh
npm install @caisson-sh/compliance-core
npm install @caisson-sh/frameworks-pack   # lists of controls, used in the example
```

Runs on a server (Node or Bun). For browsers there is `@caisson-sh/compliance-core/browser`.

## Example

The three cases that matter: a check passes, a check finds a problem, and a check has nothing to look at.

```ts
import {
  EvidencePackBlockedError,
  generateEvidencePack,
  rlsForceCollector,
  type RlsTableFact,
} from "@caisson-sh/compliance-core";
import { soc2Tsc } from "@caisson-sh/frameworks-pack";

const control = soc2Tsc.controls.find((c) => c.id === "ACCESS-CONTROL.LOGICAL");
if (!control) throw new Error("control not found");

function buildPack(tables: RlsTableFact[]) {
  return generateEvidencePack({
    tenantId: "tenant-a",
    framework: {
      id: soc2Tsc.id,
      title: soc2Tsc.title,
      version: soc2Tsc.version,
    },
    chainAnchor: { length: 1, tipHash: "a".repeat(64) }, // take this from your audit log
    controls: [
      {
        ...control!,
        controlId: control!.id,
        evidence: [rlsForceCollector().collect({ tables })],
      },
    ],
    crosswalkRollup: { cells: [] },
    now: new Date(),
  });
}

// You read these facts from your database. The package does not.
const invoices = {
  table: "invoices",
  rowSecurityEnabled: true,
  rowSecurityForced: true,
  tenantPolicyPresent: true,
};
console.log(buildPack([invoices]).manifest.summary.posture);
console.log(
  buildPack([{ ...invoices, rowSecurityForced: false }]).manifest.summary
    .posture,
);

try {
  buildPack([]);
} catch (error) {
  if (error instanceof EvidencePackBlockedError)
    console.log("no pack:", error.report.unresolved[0]?.reason);
}
```

Prints:

```text
1 of 1 controls evidence-ready; no gaps recorded.
0 of 1 controls evidence-ready; 1 gap recorded as a remediation item.
no pack: no RLS posture was gathered; tenant isolation cannot be attested
```

`buildPack(...).archive` holds the ZIP bytes: the full data as JSON, one file per control and a plain-text summary.

## What it gives you

- `generateEvidencePack`: builds the ZIP and its SHA-256. The same input gives the same `manifest` every time. If any check you pass in is `unresolved`, it throws `EvidencePackBlockedError` with the list and builds nothing.
- `rlsForceCollector`, `chainVerifyCollector`, `wormRetentionCollector`, `fieldCryptoPolicyCollector`, `aiRiskRegisterCollector`, `impersonationCollector`: ready-made checks for row-level security (Postgres rules that hide other customers' rows), audit log integrity, storage retention, field encryption, AI risks and support access.
- `passResult`, `flaggedResult`, `unresolvedResult`: the three results your own checks can return. The last two require a reason.
- `computeCrosswalkRollup`: shows which requirements of other frameworks the same evidence also touches.
- `toOscalAssessmentResults`, `toOscalPlanOfActionAndMilestones`, `toOscalCatalog`: export to OSCAL (a NIST file format for security controls). These come from [oscal-spine](../oscal-spine/README.md).
- `runComplianceSnapshotOnce`, `defineComplianceSnapshotTask`: compare today's pack with the last one and send an alert when a passing check starts to fail.
- `acceptDeviation`: records a known problem with a name, a reason and an end date, so it does not alert if it comes back before that date.

## What it does not do

- It does not look at your systems. The checks judge facts you hand them. You write the queries that collect those facts, and wrong facts give a wrong pack.
- It does not notice controls you leave out. A pack with one SOC 2 control says "1 of 1 controls evidence-ready". Compare your list with the framework yourself.
- "Evidence-ready" does not mean a control is met. It means none of the checks you passed in failed. One passing check is enough, even if it covers a small part of the control.
- It does not promise the same ZIP bytes everywhere. Bun and Node compress differently, so the SHA-256 of the ZIP differs between them. Compare or sign the `manifest`.
- It does not check that `chainAnchor` is real, and does not compare a timestamp or receipt you attach with it. Take it from [audit-worm](../audit-worm/README.md).
- It does not include the control lists. They are in [frameworks-pack](../frameworks-pack/README.md). The default control id of `fieldCryptoPolicyCollector` is in none of them, so pass your own `controlId`. It looks at one stored value per field, not at every row.
- It does not sign or store packs. Use [signing-primitive](../signing-primitive/README.md), or `@caisson-sh/compliance`.
- The comparison alerts when a check changes to failing or fails for a new reason. It is silent when a check disappears, and when the end date of an accepted problem passes. Check the end dates yourself. If evidence is missing, the run throws.
- If no channel delivers an alert, the run throws and the next run sends it again.
- It has no scheduler and no database. You store the last result and start each run.
- XML export needs the separate Java tool `oscal-cli` on your machine.
- It helps you produce evidence. It does not certify anything, it does not make you compliant, and it does not replace an auditor or a lawyer.

## Where it runs

- `@caisson-sh/compliance-core`: Node and Bun. It does not work in a browser bundle. No services and no peer dependencies.
- `@caisson-sh/compliance-core/browser`: also browsers. It has `assembleEvidenceManifest`, which builds and checks the pack data without the ZIP, and all checks except `chainVerifyCollector` and `fieldCryptoPolicyCollector`. No comparison, no OSCAL export.

## Status

Version 0.8.0, not released yet. npm has 0.7.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
