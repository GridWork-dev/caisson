# @caisson-sh/frameworks-pack

Security controls as typed data for TypeScript apps that track compliance work: starter lists for SOC 2, the HIPAA Security Rule and the EU AI Act, and functions to define your own. The lists are selections, not complete frameworks.

## Install

```sh
npm install @caisson-sh/frameworks-pack
```

The main entry runs on a server (Node or Bun), not in a browser. For browsers, use `@caisson-sh/frameworks-pack/browser`.

## Example

```ts
import { defineFramework, soc2Tsc } from "@caisson-sh/frameworks-pack";

// Which SOC 2 criteria does the list point to, and with which control?
for (const criterion of ["CC6.3", "CC5.1", "PI1.1"]) {
  const controls = soc2Tsc.controls.filter((control) =>
    control.crosswalk.some(
      (link) => link.framework === "SOC2-TSC" && link.reference === criterion,
    ),
  );
  console.log(
    criterion,
    controls.map((c) => c.id).join(", ") || "not in this list",
  );
}

// Your own list, checked when it is defined.
const mine = defineFramework({
  id: "my-controls",
  title: "My controls",
  version: "1",
  description: "Controls of an example company.",
  controls: [
    {
      id: "PROCESSING.INPUT-CHECKS",
      title: "Input checks",
      family: "Processing",
      statement: "Orders are checked for missing fields before they are saved.",
      crosswalk: [{ framework: "SOC2-TSC", reference: "PI1.2" }],
    },
  ],
});
console.log(mine.controls.length, "control of my own");
```

Prints:

```text
CC6.3 ACCESS-CONTROL.LOGICAL, ACCESS-CONTROL.DEPROVISIONING
CC5.1 not in this list
PI1.1 not in this list
1 control of my own
```

## What it gives you

- `soc2Tsc`: 17 controls that point to 26 SOC 2 criteria.
- `hipaaSecurity`: 19 controls that point to 27 paragraphs of the HIPAA Security Rule.
- `euAiAct`: 17 controls that point to 18 articles, for companies that provide high-risk AI systems.
- `defineFramework`, `defineControl`: check your own controls. They throw on an unknown field, a badly formed id or a duplicate.
- `soc2Crosswalk`, `pciDssCrosswalk`, `gdprCrosswalk`, `iso27001Crosswalk`: 6, 6, 7 and 7 requirements. Each row names a related Caisson package and says what stays your job. `regimeCrosswalks` holds these four and 11 rows for NIST SP 800-53.
- `exportRegimeCrosswalk`: one of those tables as plain data, with a disclaimer inside.
- `computeIso27001SoaRows`: draft rows for an ISO 27001 statement of applicability (which controls apply to you and why).
- `isVerificationStale`: tells you if a reviewed link was checked against an older source.

The main entry also exports all of [oscal-spine](../oscal-spine/README.md), which writes these lists as OSCAL files (a NIST file format for security controls).

## What it does not do

- No list or table here is complete. The SOC 2 list has nothing for CC5, Processing Integrity or Privacy. The HIPAA list has none for security training (164.308(a)(5)), periodic evaluation (164.308(a)(8)) or workstations (164.310(b) and (c)). The EU AI Act list leaves out prohibited uses, chatbots and generated content, general-purpose models, and the duties of companies that only use an AI system. These are examples, not all the gaps. Article 18 asks for ten years of storage, and `@caisson-sh/audit-worm` keeps seven unless you say otherwise.
- A requirement that is missing here is not one you can skip. Work from the official text. The control texts here are not the official ones. Those for HIPAA and the EU AI Act follow the public text, the others are the project's own words.
- The links to official requirements are not expert advice. Of 88 links in the three lists, one has a review record, made inside this project, and the code it covers has changed since. None is marked as reviewed by an expert.
- The tables are about Caisson packages, not about your system. `maps-to` means the same topic. `implements` (three rows) means that a test in the source repository covers the technical part inside the package. For the rows about erasure (`C1.2`, `Art. 17`), the data is gone for good only when the receipt says `irreversible: true`. With AWS KMS it never does. Neither means that you meet the requirement: `buyerResponsibility` in each row lists what is left for you.
- `computeIso27001SoaRows` never answers "not applicable". It marks the 7 controls it knows as `applicable`, whether you use the related package or not, and all others as `unresolved`. The decision and the reasons for leaving a control out are yours.
- It checks nothing in your system. [compliance-core](../compliance-core/README.md) turns the results of your own checks into an evidence pack for lists like these.
- The data changes only with a new package version. It does not follow changes in the law or in a standard.
- It helps you organize evidence. It is not legal advice, does not certify you and does not make you compliant.

## Where it runs

- `@caisson-sh/frameworks-pack`: Node 20.12 or newer, and Bun. It does not work in a browser bundle.
- `@caisson-sh/frameworks-pack/browser`: also browsers. It has the lists, the tables, the define functions and the browser part of oscal-spine.
- `@caisson-sh/frameworks-pack/registry`: also browsers. It has only the define functions and their schemas.
- It needs no service and no peer dependency.

## Status

Version 0.9.0, not released yet. npm has 0.8.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
