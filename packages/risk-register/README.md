# @caisson-sh/risk-register

Checks and scores the entries of a risk register (a list of what could go wrong, how likely it is, how bad it would be and what you do about it), and turns them into one summary document. For TypeScript apps that keep this list as data instead of a spreadsheet.

## Install

```sh
npm install @caisson-sh/risk-register @caisson-sh/audit-worm
```

You need [audit-worm](../audit-worm/README.md) only for the second example.

## Example

```ts
import { createHash } from "node:crypto";
import {
  buildRiskTreatmentPlan,
  defineRiskEntry,
} from "@caisson-sh/risk-register";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const risks = [
  defineRiskEntry({
    riskId: "R-2",
    subject: "Backups are never restored as a test",
    likelihood: "possible",
    impact: "major",
    treatmentPlan: "Restore one backup every quarter.",
    owner: "platform team",
    evidenceDigest: sha256("the restore report"),
  }),
  defineRiskEntry({
    riskId: "R-1",
    subject: "Former staff keep access",
    likelihood: "likely",
    impact: "moderate",
    treatmentPlan: null,
    owner: "it team",
    evidenceDigest: sha256("the access list"),
  }),
];

const { plan } = buildRiskTreatmentPlan({ tenantId: "tenant-a", risks });
for (const r of plan.risks)
  console.log(r.riskId, r.effectiveResidual, r.subject);
console.log(plan.summary.posture);
```

Prints:

```text
R-1 12 Former staff keep access
R-2 12 Backups are never restored as a test
2 risks on register; 1 of 2 carry a recorded treatment plan.
```

If a person disagrees with a score, record that as an override. The entry stays as it is. This needs an audit chain (a log where each entry holds a hash of the one before) from `audit-worm`, with its Postgres tables and storage:

```ts
import type { AuditChainStore } from "@caisson-sh/audit-worm";
import {
  recordResidualOverride,
  type RiskEntry,
} from "@caisson-sh/risk-register";

export async function lowerScore(
  chain: AuditChainStore,
  tenantId: string,
  entry: RiskEntry,
) {
  const { record } = await recordResidualOverride({
    chain,
    accountId: tenantId,
    riskId: entry.riskId,
    computed: entry.residual,
    overrideLikelihood: "unlikely",
    overrideImpact: "minor",
    who: "security lead",
    why: "A second check already covers this case.",
    now: new Date(),
  });
  // Pass this to buildRiskTreatmentPlan as overridesByRiskId.
  return new Map([[entry.riskId, record]]);
}
```

## What it gives you

- `defineRiskEntry`: checks one entry, adds its score and returns it. It throws a `ValidationError` on a missing, unknown or too long field.
- `computeResidual`: likelihood (1 to 5) times impact (1 to 5).
- `Likelihood`, `Impact`: the allowed ratings, from `rare` to `almost-certain` and from `negligible` to `severe`.
- `recordResidualOverride`: writes who changed a score, why, when, and both scores to the audit chain. If the write fails, it throws.
- `buildRiskTreatmentPlan`: sorts the entries, applies the overrides you pass, counts, and returns the plan as an object and as JSON text with a fixed key order.
- `RiskEntry`, `riskTreatmentPlanSchema`: Zod schemas for stored entries and plans. `RiskEntry` also checks the score.

## What it does not do

- It stores nothing. Keep the entries in your own database. Only overrides are written, to the chain you pass.
- The score is called `residual`, but it is only likelihood times impact. A treatment plan does not lower it. Rate the risk as it is after your measures if you want the usual meaning of residual risk.
- A treatment plan is free text. Any text counts as "treated" in the summary. There are no due dates, reviews or reminders.
- It does not find the latest override. You read the chain and pass the right one. An override stays in force after you change the ratings, until you stop passing it.
- `recordResidualOverride` cannot tell whether the `computed` score you pass belongs to that risk. The plan works the score out again from the ratings.
- `riskTreatmentPlanSchema` refuses a stored plan whose scores, counts or summary sentence do not fit its ratings.
- It does not notice two entries with the same `riskId`, or an override for a risk that is not on the list. An override under the wrong `riskId` throws.
- `evidenceDigest` is checked for its format only. `crosswalk` (links to requirements in other frameworks) accepts any names.
- It helps you produce evidence. It does not certify or make you compliant, and it does not tell you which risks you have.

## Where it runs

- `@caisson-sh/risk-register`: Node, Bun and browsers. Scoring and plans need no service.
- `recordResidualOverride` needs an object with the `append` function of `AuditChainStore`. The real one runs on a server and needs Postgres and write-once file storage.

## Status

Version 0.4.0, not released yet. npm has 0.3.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
