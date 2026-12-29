# @caisson-sh/standards-gate

Repository checks that a linter cannot do. Run `bun run standards`; any error fails CI. Not published.

- **Licences.** No package may depend on an AGPL package, in the workspace or on npm. Every published
  package is Apache-2.0 and has a `LICENSE` file.
- **Dependency direction.** A base package may not depend on a composition package (`compliance`,
  `ai-kit`, `agent-dev`), and composition packages may not depend on each other.
  `dependency-graph-guard.ts` checks the same on the real import graph, including dynamic imports.
- **Manifests.** A package with code has a `manifest.ts`, whose id, version and licence match
  `package.json`.
- **Tenant policies.** Row-level security written by hand in a SQL migration must match what
  `@caisson-sh/tenancy-rls` generates. The exceptions and their reasons are in
  `rls-equivalence-overrides.json`.
- **References.** No file cites a numbered decision record. Those records are not in this
  repository, so the reason itself has to be written down.
