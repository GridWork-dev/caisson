# Changelog of @caisson-sh/ui-pro

## 0.4.0 (not released yet)

- Fix credentials staying visible when they stand in a property name, such as a map keyed by connection
  string or API key. `redactValue`, `scrubDeep` and `redactEvent` now scrub names like any other text, and so
  do `PayloadViewer` (tree, raw view and copy) and the masked `diffJson`. Whether a value is hidden still
  depends on the name as it was. If two names look the same afterwards, the later ones get a number, such as
  `[REDACTED] (2)`, so no field is lost.

  `scrubForEgress` also knows Slack webhook addresses. `@caisson-sh/kernel/redact` exports `shownKeys`: the
  names of an object's fields as they may be shown.

  What to do: nothing, unless your code reads a redacted object by a name that has a credential in it.

- `PayloadViewer` adds custom keys to its default mask. With a redact set, `diffJson` returns a promise and reports masked changes without either original value. The viewers ignore serialization hooks when masking JSON.

  `DataTablePro` uses `.cs-data-grid` for its root and supports one pinned column at a time. `verifyChain` marks a missing chain start as broken. Improve keyboard navigation, virtual scroll resets, numeric filtering, CSV export, and chart ticks.

Earlier versions: see the changelog inside the package on npm.
