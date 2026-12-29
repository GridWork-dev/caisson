# Architecture

48 packages, one documentation site and one demo app. Nothing here runs as a service: each package is
a library that an application imports, and the site is a folder of static files.

| Folder      | What it holds                                                                         |
| ----------- | ------------------------------------------------------------------------------------- |
| `packages/` | 47 published packages (`@caisson-sh/<folder>`) and `brand`, which only the site uses  |
| `apps/`     | `site` (documentation and module pages) and `demos` (the interactive demos inside it) |
| `tooling/`  | repository checks, lint data, TypeScript config, test helpers, the list of demos      |
| `tools/`    | the security scan and the check that code samples on the site match the source        |

## Packages by subject

| Subject            | Packages                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core               | `kernel` (errors, hashing, config, constant-time compare), `registry-schema`, `migrate`                                                                 |
| Tenants and access | `tenancy-rls`, `auth`, `org-controls`, `rate-limit`, `access-review`                                                                                    |
| Audit and evidence | `audit-worm`, `signing-primitive`, `verify-pack`, `compliance-core`, `frameworks-pack`, `oscal-spine`, `risk-register`, `trust-page`, `artifact-render` |
| Data protection    | `field-crypto`, `retention-runner`                                                                                                                      |
| Money              | `billing` (webhook signatures), `billing-orchestration` (checkout and events), `credits`, `ai-meter`                                                    |
| AI features        | `ai-config`, `prompt-registry`, `guardrails`, `ai-evals`                                                                                                |
| Agents             | `agent-kernel`, `agent-runner`, `agent-trajectory`, `tool-exec`, `mcp-server`                                                                           |
| On-device          | `local-store`, `local-inference`, `local-privacy`, `local-sync`                                                                                         |
| Operations         | `jobs`, `email`, `alerting`, `observability`                                                                                                            |
| Interface          | `ui`, `ui-pro`, `ds-manifest`                                                                                                                           |
| Compositions       | `compliance`, `ai-kit`, `agent-dev`                                                                                                                     |
| Generator          | `cli` (`create-caisson` and `caisson`)                                                                                                                  |

## Dependencies point down

`kernel` depends on no other package here. The three compositions, `compliance`, `ai-kit` and
`agent-dev`, combine smaller packages (comments in the code also say "edition" or "bundle"); nothing may depend on them, and they may not depend on each
other. Two checks enforce it: `tooling/standards-gate` reads the package files, and dependency-cruiser
follows the real imports, including dynamic ones.

## Outside services sit behind an interface

| For              | Package                            | Included adapters                                                   |
| ---------------- | ---------------------------------- | ------------------------------------------------------------------- |
| AI models        | `ai-kit`, `ai-config`              | the Vercel AI SDK; no other package may import a provider SDK       |
| Background jobs  | `jobs`                             | in-memory, pg-boss, BullMQ, Trigger.dev, Inngest                    |
| Encryption keys  | `field-crypto`                     | derived from one master key, or AWS, GCP and Azure key services     |
| Write-once files | `audit-worm`                       | S3, Google Cloud Storage, Cloudflare R2, Azure Blob, a local folder |
| Payments         | `billing`, `billing-orchestration` | Stripe, Paddle, Lemon Squeezy, Polar                                |
| Email            | `email`                            | Resend, Postmark, SMTP, SES, and one that captures mail for tests   |

The adapters are tested against stubs and recorded data. The tests under `packages/*/live` talk to the
real services and need your own accounts; `bun run check` does not run them.

## Two entry points

Many packages have a second entry, `@caisson-sh/<name>/browser`, with the part that needs no Node
module. A test walks the imports of that entry, because a bundler replaces a Node module silently
instead of failing. The interactive demos are built on these entries.

## Tests

Database tests run on PGlite, a Postgres inside the process, so they need neither Docker nor a server.
Output that must stay stable, such as evidence packs and generated projects, is compared byte for byte
with files under `__golden__/`.

More: [decisions](decisions.md) · [security model](security-model.md) ·
[external anchoring](security/external-anchoring.md)
