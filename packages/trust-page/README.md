# @caisson-sh/trust-page

Turns the results of your control checks into one static HTML page and one JSON file you can show your customers, with only the fields you chose. It needs an evidence manifest (the checked list of your controls and their evidence) from [compliance-core](../compliance-core/README.md).

## Install

```sh
npm install @caisson-sh/trust-page @caisson-sh/compliance-core
```

## Example

```ts
import {
  assembleEvidenceManifest,
  passResult,
} from "@caisson-sh/compliance-core";
import { generateTrustPage } from "@caisson-sh/trust-page";

const manifest = assembleEvidenceManifest({
  tenantId: "tenant-42",
  framework: {
    id: "example-controls",
    title: "Example Controls",
    version: "2026.1",
  },
  chainAnchor: { length: 1, tipHash: "0".repeat(64) }, // made up for the demo
  crosswalkRollup: { cells: [] },
  controls: [
    {
      controlId: "BACKUP.RESTORE-TEST",
      title: "Restore test",
      family: "Backup",
      statement: "A backup is restored every quarter.",
      crosswalk: [],
      evidence: [
        passResult({
          collectorId: "restore-log",
          controlId: "BACKUP.RESTORE-TEST",
          title: "Restore log",
          summary: "The last restore worked.",
          facts: { rowsRestored: 1200 },
          manualSlots: [],
        }),
      ],
    },
  ],
});

const page = generateTrustPage(manifest);
console.log(page.json.trim());
console.log("page starts with:", page.html.split("\n")[0]);
console.log("tenant id on the page:", page.html.includes("tenant-42"));
```

Prints:

```text
{
  "facts": {
    "framework.title": "Example Controls",
    "framework.version": "2026.1",
    "summary.controlsReady": 1,
    "summary.controlsWithGaps": 0,
    "summary.posture": "1 of 1 controls evidence-ready; no gaps recorded.",
    "summary.totalControls": 1
  },
  "crosswalk": []
}
page starts with: <!doctype html>
tenant id on the page: false
```

## What it gives you

- `generateTrustPage`: returns `{ html, json }` as two strings. The HTML has its styles inside, no scripts and no outside requests. The same input gives the same output.
- `DEFAULT_TRUST_PAGE_ALLOWLIST`: the six fields shown by default: framework title and version, the summary sentence, and three control counts.
- `flattenManifestFacts`: every field you could allow, with its key, such as `controls.byId.<controlId>.title`. Pass your own keys as `allowlist`.
- `CROSSWALK_ROLLUP_ROWS_KEY`: add this key to show the table that maps your controls to other frameworks.

## What it does not do

- It does not host the page. Write the two strings to files and put them on your own site. Nothing updates them, and no date is printed, so generate them again when your evidence changes.
- It has no sign-in and no access control. Whoever can open the file sees it.
- It does not look at your systems. It shows what the manifest says, whether or not that is true.
- The page is plain. It uses the raw keys, such as `summary.controlsReady`, as labels, and there is no option for a logo, title or theme.
- Name a control by its id: `controls.byId.<controlId>.title`. Keys by position are gone, and a control id that appears twice throws.
- A key that does not exist is skipped without an error, and there are no wildcards. Read the output before you publish it.
- The framework table shows no control ids in the HTML, but the JSON file contains them. Check both files.
- It throws a `ValidationError` if a shown text contains the word "compliant", "certified" or "verified". Other claims, such as "we passed the audit", get through.
- A row of the framework table shows that it has a note. To publish the text of the notes, add `crosswalkRollup.notes` to your allowlist.
- It helps you present evidence. It does not certify or make you compliant, and it is not an audit opinion.

## Where it runs

- `@caisson-sh/trust-page`: Node, Bun and browsers. It needs no service. In a browser, build the manifest with `@caisson-sh/compliance-core/browser`, because the main entry of that package does not work there.

## Status

Version 0.4.0, not released yet. npm has 0.3.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
