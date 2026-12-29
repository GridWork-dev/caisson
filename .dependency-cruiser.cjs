/**
 * Import boundaries on the real module graph: dynamic `import()`, `require()` and imports that go
 * through other files, which the linter does not see. The linter (`.oxlintrc.json`) gives the fast
 * signal in the editor; tooling/standards-gate checks licences, which this tool cannot read well.
 *
 * Run it with `bun tooling/standards-gate/src/dependency-graph-guard.ts`.
 */

// The list of provider SDKs and of composition packages is shared with the linter.
const {
  PROVIDER_SDK_RE,
  BUNDLE_META_DIRS,
} = require("./tooling/lint-policy/boundary-policy.cjs");

const COMPOSITIONS = BUNDLE_META_DIRS;
// The trailing slash matters: without it `packages/compliance` also matches
// `packages/compliance-core`.
const COMPOSITION_PATHS = `packages/(${COMPOSITIONS.join("|")})/`;

// One rule per composition package, so that a file may still import from its own package.
const compositionIsolation = COMPOSITIONS.map((e) => ({
  name: `no-composition-cross-${e}`,
  comment: `${e} combines smaller packages and must not be imported by another composition package.`,
  severity: "error",
  from: {
    path: `packages/(${COMPOSITIONS.filter((o) => o !== e).join("|")})/`,
  },
  to: { path: `packages/${e}/` },
}));

/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-provider-sdk-outside-ai",
      comment:
        "Only @caisson-sh/ai-config + @caisson-sh/ai-kit may reach a provider SDK — incl. dynamic/transitive.",
      severity: "error",
      from: { pathNot: "packages/(ai-config|ai-kit)" },
      to: { path: PROVIDER_SDK_RE },
    },
    {
      name: "down-only-no-base-to-composition",
      comment:
        "No other package may depend on a composition package. The rule covers every folder in " +
        "packages/, so a new package is included by default.",
      severity: "error",
      from: { path: "^packages/", pathNot: COMPOSITION_PATHS },
      to: { path: COMPOSITION_PATHS },
    },
    ...compositionIsolation,
    {
      name: "no-circular",
      comment: "Circular dependency — breaks composition + build ordering.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    // Record the edge into node_modules (so the provider-SDK `to` rule still matches) but never
    // recurse INTO it — following the full npm tree OOM-crashes the cruiser. Skip build output too.
    doNotFollow: {
      path: "node_modules",
      dependencyTypes: ["npm-no-pkg", "npm-unknown"],
    },
    exclude: { path: "(^|/)(\\.next|dist|\\.turbo|coverage)(/|$)" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
  },
};
