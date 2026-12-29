# @caisson-sh/artifact-render

Three small helpers for text you publish about your security controls: block words that claim too much, keep only the fields you chose to show, and build a checked "this control, this evidence" row. For a finished page, use [trust-page](../trust-page/README.md), which is built on them.

## Install

```sh
npm install @caisson-sh/artifact-render
```

## Example

```ts
import {
  redactToAllowlist,
  renderCitationRow,
} from "@caisson-sh/artifact-render";

const internal = {
  product: "Example Notes",
  region: "eu-west",
  tenantId: "tenant-42",
};
const shown = redactToAllowlist(internal, ["product", "region"]);
console.log(JSON.stringify(shown));

const row = renderCitationRow({
  control: "A.5.15",
  claim: "applicable",
  justification: "Each customer's rows are separated in the database.",
  evidencePointer: "access-report-march",
});
console.log(row.control, "is", row.claim);

try {
  renderCitationRow({ ...row, justification: "We are certified." });
} catch {
  console.log("rejected: the text claims a certification");
}
```

Prints:

```text
{"product":"Example Notes","region":"eu-west"}
A.5.15 is applicable
rejected: the text claims a certification
```

## What it gives you

- `redactToAllowlist`: returns a new object with only the keys on your list, in the order of your list.
- `isReadinessLanguage`: `false` if a text contains the word "compliant", "certified" or "verified", in any letter case.
- `assertReadinessLanguage`: the same check, but it throws a `ValidationError` that names the field and does not repeat the text.
- `READINESS_LANGUAGE_BANNED_WORDS_RE`: the pattern behind both.
- `renderCitationRow`: checks the lengths of `control`, `claim`, `justification` and the optional `evidencePointer`, runs the word check on the first three, and returns the trimmed row. It throws on an empty, too long or unknown field.
- `citationRowToJson`: the row as a plain JSON object.

## What it does not do

- The word check knows three English words, not their meaning. "Full compliance achieved" and "we passed the audit" get through. "Not yet compliant" is rejected. Read your text before you publish it.
- It does not check `evidencePointer` for those words, and it does not check that the evidence exists.
- `redactToAllowlist` looks at top-level keys only. If you allow a key that holds an object, everything inside it is shown. A key on your list that the data does not have is left out without an error, so a typo hides a field.
- It produces no HTML or PDF and does not escape text. Escape the values before you put them in a page.
- It helps you word and trim what you publish. It does not certify or make you compliant, and it is not legal advice.

## Where it runs

- `@caisson-sh/artifact-render`: Node, Bun and browsers. It needs no service, no database and no settings.

## Status

Version 0.2.7, not released yet. npm has 0.2.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
