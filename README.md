# Caisson

TypeScript packages for software that handles other people's sensitive data: tenant isolation in
Postgres, an audit log that shows tampering, field encryption, evidence for audits, and spending limits
for AI calls.

47 packages, each usable on its own, on npm as [`@caisson-sh/*`](https://www.npmjs.com/org/caisson-sh), partly in
older versions: see [What is on npm](#what-is-on-npm).

**Status: paused.** The packages have many tests, but nobody I know of uses them in production. I fix
problems when I have time and add no new features.

![The audit log demo: one entry was edited, and every entry from there on is marked as tampered](docs/images/audit-worm.png)

## Who it is for

Developers of a multi-customer web application in TypeScript who want to see, or reuse, working code for
the parts an auditor asks about. The packages help to produce evidence. They do not make anyone
compliant and certify nothing.

## Quick start: two minutes

You need [Bun](https://bun.sh). In an empty folder:

```sh
bun add @caisson-sh/kernel @caisson-sh/tenancy-rls @electric-sql/pglite
```

Save this as `try.ts`:

```ts
import { PGlite } from "@electric-sql/pglite";
import { anchorChain, chainEntry, verifyChain } from "@caisson-sh/kernel/node";
import { buildTenantPolicySql, withTenant } from "@caisson-sh/tenancy-rls";

// Postgres inside this process: no server, no Docker.
const db = new PGlite();
await db.exec(`
  CREATE ROLE app NOLOGIN;
  CREATE TABLE note (account_id text NOT NULL, body text NOT NULL);
  ${buildTenantPolicySql("note")}
`);
const add = (account: string, body: string) =>
  withTenant(db, account, (tx) =>
    tx.query("INSERT INTO note VALUES ($1, $2)", [account, body]),
  );
await add("acme", "salaries");
await add("globex", "merger plan");

// The query has no WHERE. Postgres still returns only the rows of the active tenant.
const seen = await withTenant(db, "acme", (tx) =>
  tx.query("SELECT body FROM note"),
);
console.log("acme sees:", seen.rows);

// An audit log in which every entry contains the hash of the one before.
const first = chainEntry(null, { who: "ana", did: "read salaries" });
const second = chainEntry(first, { who: "ben", did: "deleted them" });
const anchor = anchorChain([first, second]);
console.log("log intact:", verifyChain([first, second], anchor).valid);

const edited = { ...first, payload: { who: "eve", did: "nothing" } };
console.log("after an edit:", verifyChain([edited, second], anchor));
```

```sh
bun try.ts
```

It prints the one row of `acme`, then `log intact: true`, then `valid: false, brokenAt: 0`.

## What is inside

| Subject            | Start with                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Tenant isolation   | [`tenancy-rls`](packages/tenancy-rls): Postgres returns nothing when a query forgets its tenant                            |
| Audit log          | [`audit-worm`](packages/audit-worm): hash chain in Postgres, last hash in write-once storage                               |
| Encryption         | [`field-crypto`](packages/field-crypto): one key per tenant, a value that only opens in its own row                        |
| Evidence           | [`compliance-core`](packages/compliance-core) builds a pack, [`verify-pack`](packages/verify-pack) checks it independently |
| AI spending limits | [`ai-meter`](packages/ai-meter): credits are reserved before a call and settled after it                                   |

The full list is in [docs/architecture.md](docs/architecture.md). Every package has its own README.

- [Decisions](docs/decisions.md): fourteen choices, why, and what they cost
- [Security model](docs/security-model.md): what is defended and where that ends
- [Contributing](CONTRIBUTING.md) · [Reporting a vulnerability](SECURITY.md)

## What is on npm

Reviews by AI models in December 2026 found defects in the versions of September 2026. 14 of the 47 packages have a repaired version on npm. The other 33 on npm are still the old ones: do not use those for real data.

**Published, the same code as here:** [`auth`](packages/auth) 0.4.7, [`billing-orchestration`](packages/billing-orchestration) 0.5.0, [`field-crypto`](packages/field-crypto) 2.0.0, [`guardrails`](packages/guardrails) 0.5.3, [`local-privacy`](packages/local-privacy) 0.3.0, [`signing-primitive`](packages/signing-primitive) 0.5.0.

**Published, but this repository is a step further:** [`ai-config`](packages/ai-config) (npm 0.3.12, here 0.4.0), [`audit-worm`](packages/audit-worm) (npm 3.0.0, here 3.0.1), [`billing`](packages/billing) (npm 0.6.11, here 0.6.12), [`jobs`](packages/jobs) (npm 0.7.6, here 0.8.0), [`kernel`](packages/kernel) (npm 0.10.2, here 0.11.0), [`mcp-server`](packages/mcp-server) (npm 1.0.1, here 2.0.0), [`rate-limit`](packages/rate-limit) (npm 0.3.0, here 0.3.1), [`tenancy-rls`](packages/tenancy-rls) (npm 0.7.0, here 0.7.1). The versions here are not released yet, and their changelogs say what the ones on npm still lack.

<details>
<summary>Not released yet: the other 33 packages</summary>

| Package                                         | Here, not released | On npm, old |
| ----------------------------------------------- | ------------------ | ----------- |
| [`access-review`](packages/access-review)       | 0.4.0              | 0.3.6       |
| [`agent-dev`](packages/agent-dev)               | 0.7.0              | 0.6.11      |
| [`agent-kernel`](packages/agent-kernel)         | 0.9.0              | 0.8.1       |
| [`agent-runner`](packages/agent-runner)         | 0.4.0              | 0.3.3       |
| [`agent-trajectory`](packages/agent-trajectory) | 0.7.0              | 0.6.2       |
| [`ai-evals`](packages/ai-evals)                 | 0.6.0              | 0.5.3       |
| [`ai-kit`](packages/ai-kit)                     | 0.7.0              | 0.6.6       |
| [`ai-meter`](packages/ai-meter)                 | 1.2.0              | 1.1.4       |
| [`alerting`](packages/alerting)                 | 0.4.0              | 0.3.3       |
| [`artifact-render`](packages/artifact-render)   | 0.2.7              | 0.2.6       |
| [`cli`](packages/cli)                           | 0.10.0             | 0.9.0       |
| [`compliance`](packages/compliance)             | 3.0.0              | 2.0.0       |
| [`compliance-core`](packages/compliance-core)   | 0.8.0              | 0.7.3       |
| [`credits`](packages/credits)                   | 0.7.0              | 0.6.4       |
| [`ds-manifest`](packages/ds-manifest)           | 0.4.0              | 0.3.5       |
| [`email`](packages/email)                       | 2.0.0              | 1.0.0       |
| [`frameworks-pack`](packages/frameworks-pack)   | 0.9.0              | 0.8.3       |
| [`local-inference`](packages/local-inference)   | 0.3.0              | 0.2.2       |
| [`local-store`](packages/local-store)           | 2.0.0              | 1.1.3       |
| [`local-sync`](packages/local-sync)             | 0.3.0              | 0.2.3       |
| [`migrate`](packages/migrate)                   | 0.3.0              | 0.2.15      |
| [`observability`](packages/observability)       | 0.4.0              | 0.3.10      |
| [`org-controls`](packages/org-controls)         | 0.5.0              | 0.4.3       |
| [`oscal-spine`](packages/oscal-spine)           | 0.3.0              | 0.2.3       |
| [`prompt-registry`](packages/prompt-registry)   | 2.0.0              | 1.1.3       |
| [`registry-schema`](packages/registry-schema)   | 0.7.0              | 0.6.0       |
| [`retention-runner`](packages/retention-runner) | 0.3.0              | 0.2.3       |
| [`risk-register`](packages/risk-register)       | 0.4.0              | 0.3.6       |
| [`tool-exec`](packages/tool-exec)               | 0.5.0              | 0.4.1       |
| [`trust-page`](packages/trust-page)             | 0.4.0              | 0.3.6       |
| [`ui`](packages/ui)                             | 0.7.0              | 0.6.8       |
| [`ui-pro`](packages/ui-pro)                     | 0.4.0              | 0.3.9       |
| [`verify-pack`](packages/verify-pack)           | 0.2.6              | 0.2.5       |

</details>

The `CHANGELOG.md` of each package says what was wrong and what you have to change.

## Limits

- No person outside the project has reviewed the security. AI models did, and found defects. Read the
  code before you rely on it.
- Cloud storage, key services, payment providers and AI providers are tested against stubs. The tests
  against the real services need your own accounts.
- Database code is for Postgres. `local-store` and the tests need Bun; most other packages also run on
  Node.
- Some packages do not work in a browser through their main entry. Where a browser version exists, it is
  `@caisson-sh/<name>/browser`.

## Work on it

```sh
bun install
bun run check
```

That builds and tests everything without Docker, accounts or keys. For the documentation site and the
demos: `bun run build`, then `bun run --filter @caisson-sh/site dev`.

## How it was built

I picked the problem, set the rules and made the design calls. AI agents wrote most of the code. It is
checked by automated tests against a real Postgres engine, by byte-for-byte comparison of generated
files, and by rules on which package may import which.

## Licence

[Apache-2.0](LICENSE), Copyright 2026 GridWork. Third-party material is listed in
[NOTICE](NOTICE).
