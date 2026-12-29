# @caisson-sh/lint-policy

Lint data and one lint rule for this repository. Not published.

| File                   | What it is                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `boundary-policy.cjs`  | The provider SDKs that only `ai-config` and `ai-kit` may import, and the composition packages. |
| `slop-plugin.js`       | The `caisson-slop` oxlint rule: no inline styles, raw colours or filler copy in UI components. |
| `canary.oxlintrc.json` | Config for `bun run lint:canary`, which proves that both plugins still load and still report.  |
| `__fixtures__/`        | Files that break the rules on purpose, for the canary and the boundary tests.                  |

Rule levels are in the root `.oxlintrc.json`.
