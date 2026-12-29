# @caisson-sh/agent-runner

Starts a coding agent's command-line program in the background with a clean environment (your other keys are not passed on), saves its output to a file, and gives you a short report, for TypeScript developers who run agents from their own scripts. It is not a sandbox.

Four packages belong together, and this is the one to start with. It works on its own. [agent-trajectory](../agent-trajectory/README.md) is the event log a run can be written to. [agent-kernel](../agent-kernel/README.md) holds checked definitions of agents, skills and rules. [agent-dev](../agent-dev/README.md) writes those definitions out as files for coding tools, and needs Bun.

## Install

```sh
npm install @caisson-sh/agent-runner
```

Runs on a server (Node or Bun). For browsers there is `@caisson-sh/agent-runner/browser`, which cannot start anything.

## Example

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAgentRunner } from "@caisson-sh/agent-runner";

process.env["DATABASE_PASSWORD"] = "only-for-the-parent";
// Stands in for an agent: prints one JSON line, as a real one does at the end.
const standIn = `console.log(JSON.stringify({ type: "result",
  result: "sees the password: " + ("DATABASE_PASSWORD" in process.env) }))`;

const folder = mkdtempSync(join(tmpdir(), "runner-"));
const runner = createAgentRunner({ runsRoot: join(folder, "runs") });
const { runId } = runner.spawn({
  provider: {
    binary: process.execPath,
    args: ["-e", standIn],
    model: "demo",
    baseUrlEnv: "AGENT_URL",
    authEnv: "AGENT_KEY",
  },
  task: "Add a test",
  worktree: folder,
  authKey: "demo-key",
  baseUrl: "https://example.com",
});

while (runner.status(runId).status === "running") await sleep(50);
const report = runner.finalReport(runId);
console.log(`${report.status}, ${report.result}`);
```

Prints:

```text
done, sees the password: false
```

With a real agent. This needs the `claude` program on your `PATH` and an Anthropic API key:

```ts
import {
  CLAUDE_CLI_PROFILE,
  createAgentRunner,
} from "@caisson-sh/agent-runner";

const runner = createAgentRunner({ runsRoot: "./agent-runs" });

export function start(task: string, worktree: string, authKey: string): string {
  // For a normal Anthropic API key. The profile's own setting, ANTHROPIC_AUTH_TOKEN, is for bearer tokens.
  const provider = { ...CLAUDE_CLI_PROFILE, authEnv: "ANTHROPIC_API_KEY" };
  return runner.spawn({
    provider,
    task,
    worktree,
    authKey,
    baseUrl: "https://api.anthropic.com",
  }).runId;
}
```

## What it gives you

- `createAgentRunner`: `spawn` starts a run and returns at once. `status`, `tail` and `list` look at runs, `kill` asks one to stop, and `finalReport` returns the result text, the number of tool calls and the edited files. With a `recorder` (a store from agent-trajectory), `record` writes a run to that log. Text and tool arguments become hashes.
- `ProviderConfig`: describes any agent program: its command, arguments, model, and the names of the variables for its address and key. `{task}` and `{model}` are filled in only as whole arguments, and no shell is used.
- `CLAUDE_CLI_PROFILE`: a ready description for Claude Code. Its flags tell the program to accept file edits without asking and to load no MCP servers (external tool servers).
- `buildEngineEnv`, `PASSTHROUGH_KEYS`: the new environment for the agent. From yours it copies `PATH`, `TERM`, `TZ`, `TMPDIR` and three language settings. It adds the address, the one key, an empty home folder and a few settings.

## What it does not do

- It does not lock the agent in. The agent runs as your user, with network access, and can read every file you can read, your real home folder included. On Linux it can also read the environment your own program was started with, keys included, from `/proc`. Only its own environment, the home setting and the start folder are controlled. Use a container, a virtual machine or a separate user for real isolation.
- It does not hide the agent's own key. The agent can print it into its output.
- It does not make a Git worktree. `worktree` can be any existing folder. Pass a copy you can throw away.
- It does not stop a run by itself. There is no time or cost limit, and a run goes on when your program exits.
- `kill` sends one stop signal (SIGTERM) and marks the run `killed`, even if the program ignores it. A finished run keeps its state. Programs the agent started keep running.
- `done` means the agent printed a `result` line, not that the work succeeded. The exit code is not read. A `result` that reports an error gives the status `error`.
- `filesTouched` and `toolCalls` come from the agent's own output. Files changed by a shell command are missing. Check `git diff`.
- It reads one output format: JSON lines as Claude Code prints them with `stream-json`. With other output the report is empty and the status is `error`, even if the program succeeded.
- It does not clean up. The task and the full output stay in `runsRoot` as plain files.
- `record` does nothing without a `recorder`. It throws while the run is still going, and so does a second `record`. Token counts are not logged.

## Where it runs

- `@caisson-sh/agent-runner`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/agent-runner/browser`: also browsers. It has only `ProviderConfig`, `CLAUDE_CLI_PROFILE`, `PASSTHROUGH_KEYS` and `buildEngineEnv`.
- You install the agent program yourself. No other services and no peer dependencies.

## Status

Version 0.4.0, not released yet. npm has 0.3.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
