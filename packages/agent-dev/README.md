# @caisson-sh/agent-dev

Write your rules, skills and agents for coding tools once in TypeScript, and generate files for Claude Code, Codex, Cursor, Devin, Windsurf, GitHub Copilot and Cline from them. Bun only.

Four packages belong together. To start a coding agent and watch it, begin with [agent-runner](../agent-runner/README.md). Come here when you want the generated files. This package also passes on everything from [agent-kernel](../agent-kernel/README.md) (the checked definitions) and the main functions of agent-runner, so one import is enough. [agent-trajectory](../agent-trajectory/README.md) is the event log a run can be written to.

## Install

```sh
npm install @caisson-sh/agent-dev
```

Runs on a server with Bun, not on Node and not in a browser.

## Example

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  defineRule,
  renderHarnessBundles,
  writeBundle,
} from "@caisson-sh/agent-dev";

const rule = defineRule({
  name: "no-any",
  description: "Do not use the any type.",
  severity: "error",
  activation: "paths",
  paths: ["src/**/*.ts"],
});

const files = renderHarnessBundles({ artifacts: [rule], hooks: [] });
const folder = mkdtempSync(join(tmpdir(), "rules-"));
for (const path of writeBundle(folder, files))
  console.log(relative(folder, path));
console.log("warnings:", files.warnings.length);
```

Prints:

```text
.claude/rules/no-any.md
.claude/hooks.json
AGENTS.md
.cursor/rules/no-any.mdc
.devin/rules/no-any.md
.windsurf/rules/no-any.md
.github/copilot-instructions.md
.github/instructions/no-any.instructions.md
.clinerules/no-any.md
warnings: 1
```

The warning says that the Claude Code file leaves out the `paths` limit.

## What it gives you

- `defineAgent`, `defineSkill`, `defineRule`, `validateArtifactSet`: build definitions and check them. A wrong field throws.
- `renderHarnessBundles`: returns all files as text, and warnings where a tool's file cannot say when a rule applies. It writes nothing.
- `writeBundle`: writes the files. It checks all of them first and throws before writing if a path leaves the folder or a text looks like a secret.
- `CAISSON_DEFAULT_ARTIFACTS`: a small ready set of four rules, three skills and three agents.
- `createAgentDevEdition`: one object with the file writer, a step history, a local search store and a command gate (a list of commands that may run).
- `createToolExec`: the command gate alone. See [tool-exec](../tool-exec/README.md).
- `LocalStore`: the local search store alone, in SQLite. See [local-store](../local-store/README.md).
- `createAgentRunner`: starts a coding agent. See [agent-runner](../agent-runner/README.md).

## What it does not do

- It does not make a tool follow the rules. The files are text for the tool to read. `tools`, `severity` and `capabilities` are copied into them and enforced by nothing here.
- `.claude/hooks.json` is a list in this package's own format. Nothing here runs it, and the names in it are not checked.
- It overwrites. Your own `AGENTS.md` or `.github/copilot-instructions.md` is replaced without a question. It refuses symbolic links at or below the target folder. Commit first, or write to an empty folder.
- It does not delete files of definitions you removed.
- Agents get their own file only for Claude Code and Cursor. For the other tools they are only text in `AGENTS.md` and `.github/copilot-instructions.md`. `trigger` and `dependencies` appear in no generated file. There is no warning about either.
- The secret check looks for credential assignments and recognizable credential formats. The check goes by field names and shapes, so it can refuse harmless text. A JSON file that has the same key twice in one object is refused too. Strings in a JSON list are joined for scanning, so even a list containing only the opening and closing private-key markers is refused. Some secrets can pass the check, including an unrecognized value in a schema description or a password passed as a separate argument after `--password`. There is no switch: rename the field, or leave the file out of the bundle.
- Scripts inside a skill are left out, with a warning, unless you pass `allowScripts: true`. `createAgentDevEdition` with the ready set writes a shell script without asking.
- `createAgentDevEdition` does not connect its parts. The step history records nothing unless `audited: true` and you call `record`. The search store is in memory unless you pass `tenant` or `memoryPath`. The gate refuses every command until you pass an `allowlist`.
- An agent you start with `createAgentRunner` does not go through the command gate.

## Where it runs

- `@caisson-sh/agent-dev`: Bun only, because it loads `bun:sqlite`. It does not work on Node or in a browser bundle. On Node, use agent-kernel and agent-runner directly. They do not generate files.
- `createAgentDevEdition` and `LocalStore` load a native SQLite extension. On macOS they look for the SQLite that Homebrew installs, because Apple's version cannot load extensions.
- No other services and no peer dependencies.

## Status

Version 0.7.0, not released yet. npm has 0.6.11, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
