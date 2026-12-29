# @caisson-sh/oscal-spine

Turns your list of security controls and the evidence for them into OSCAL files (NIST's JSON format for security controls and assessments), for TypeScript apps that hand such files to an auditor or a compliance tool.

## Install

```sh
npm install @caisson-sh/oscal-spine
```

The main entry runs on a server (Node or Bun), not in a browser. `@caisson-sh/oscal-spine/browser` has a smaller set for browsers.

## Example

```ts
import {
  toOscalBundle,
  type OscalEvidencePackManifest,
} from "@caisson-sh/oscal-spine";

const manifest: OscalEvidencePackManifest = {
  formatVersion: "3",
  tenantId: "tenant-a",
  framework: { id: "my-controls", title: "My controls", version: "1" },
  // The number of entries and the newest hash of your audit log.
  chainAnchor: { length: 1, tipHash: "a".repeat(64) },
  controls: [
    {
      controlId: "ACCESS.MFA",
      title: "Second factor at sign-in",
      family: "Access",
      statement: "All staff sign in with a second factor.",
      crosswalk: [],
      readiness: "gap",
      evidence: [
        {
          collectorId: "sign-in-report",
          title: "Sign-in report",
          summary: "38 of 40 accounts use a second factor.",
          status: "flagged",
          reason: "2 accounts have no second factor",
          facts: {},
          manualSlots: [],
        },
      ],
    },
  ],
  summary: {
    totalControls: 1,
    controlsReady: 0,
    controlsWithGaps: 1,
    totalEvidenceItems: 1,
    posture: "0 of 1 controls ready",
  },
  crosswalkRollup: { cells: [] },
};

const files = toOscalBundle(manifest, {
  now: new Date("2026-10-01T09:00:00Z"),
});
const result = files.assessmentResults["assessment-results"].results[0];
const plan = files.planOfActionAndMilestones["plan-of-action-and-milestones"];
console.log(result?.findings[0]?.target.status.state);
console.log(plan["poam-items"][0]?.description);
```

Prints:

```text
not-satisfied
Remediation required for ACCESS.MFA: sign-in-report: 2 accounts have no second factor
```

## What it gives you

- `toOscalBundle`: assessment results and a plan of action (the list of open gaps) from one manifest. `toOscalAssessmentResults` and `toOscalPlanOfActionAndMilestones` make one of them.
- `toOscalCatalog`: your own controls as an OSCAL catalog, sorted and grouped by family.
- `toOscalAssessmentPlan`: a short assessment plan that names the framework and includes all controls.
- `toOscalIso27001Soa`: a draft of an ISO 27001 statement of applicability (which controls apply to you and why) from rows you supply.
- `parseOscalEvidencePackManifest`: checks a manifest. It throws on unknown fields and on totals that do not add up.
- `convertJsonToXml`, `convertAndValidate`: XML output through the separate program `oscal-cli`. `oscalCliAvailable` tells you if it is installed.
- `createOscalHttpTransport`: sends both files to an HTTPS address, with an optional bearer token.
- `nist80053Crosswalk`: 11 NIST SP 800-53 controls and the Caisson package related to each.

The same input, `now` and `newId` give the same output. Without `newId`, the ids are random.

## What it does not do

- It does not assess anything. `satisfied` in the results only means that you passed in `readiness: "ready"`. The evidence comes from you, for example through [compliance-core](../compliance-core/README.md).
- It does not write `manualSlots` (attachments a person must add) or `facts` to the files.
- It does not check the JSON files against the official OSCAL schema. `convertAndValidate` checks only the XML version of results, plan of action and assessment plan, and skips the extra OSCAL constraint rules.
- `nist80053Crosswalk` is a small selection, not NIST coverage. The npm package also holds the full NIST catalog, version 5.2.0, with 1,196 controls and enhancements, 182 of them withdrawn. No function returns it: read `src/vendor/nist-800-53-rev5-catalog.json` from the package folder.
- The assessment plan has no test steps and names no system security plan.
- Without `assessmentPlan` or `assessmentPlanHref`, the results link to a default web address, and this package does not put a plan there. Set one of them.
- With no gaps, the plan of action still has one item, "No open remediation items".
- `toOscalCatalog` leaves out links to other frameworks. If two frameworks use the same control id, it keeps one and does not warn you.
- Sending is one attempt per file. It throws on an error and does not retry. If the second file fails, the first has already arrived. It refuses plain HTTP and private addresses.
- The ISO file cannot say that a control does not apply: a row is `applicable` or `unresolved`. Its fixed texts describe the controls as Caisson mechanisms.
- It helps you produce evidence. It does not certify you, make you compliant or give you FedRAMP status.

## Where it runs

- `@caisson-sh/oscal-spine`: Node 20.12 or newer, and Bun. It does not work in a browser bundle.
- `@caisson-sh/oscal-spine/browser`: also browsers. It has the catalog, the assessment plan, the manifest check and the crosswalk, without results, plan of action, sending, XML and the ISO file.
- XML needs `oscal-cli` on your `PATH`. Nothing else needs a service or a peer dependency.

## Status

Version 0.3.0, not released yet. npm has 0.2.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
