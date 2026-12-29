# Changelog of @caisson-sh/agent-kernel

## 0.9.0 (not released yet)

- Breaking: Audited stores need atomic `compareAndSwap(expectedTipHash, snapshot)` instead of `write`. A missing or malformed stored anchor is refused. Runs start at `spec` and can restart after `ship`. Invalid guard decisions deny, predicates must return `true`, and command hooks discard output. Implement the atomic store method and recover any missing or malformed anchor from trusted storage. If a history never had one, check it with `verifyChain(entries)` and store `anchorChain(entries)`, both from `@caisson-sh/kernel/node`. Use a separate store for unfinished runs. Pass the latest independently retained anchor to `record` as the fourth argument to detect stale backups, and save the anchor that record returns.

Earlier versions: see the changelog inside the package on npm.
