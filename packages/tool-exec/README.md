# @caisson-sh/tool-exec

Lets an AI agent, or any code you do not fully trust to choose, start only the programs you listed, with arguments you checked first. It is not a sandbox: a program that starts has all the rights of your own process.

## Install

```sh
npm install @caisson-sh/tool-exec zod
```

Runs on a server (Node or Bun), not in a browser. `@caisson-sh/tool-exec/browser` has the checks without the part that starts programs.

## Example

```ts
import { z } from "zod";
import { createToolExec } from "@caisson-sh/tool-exec";

const tools = createToolExec({
  allowlist: [
    {
      name: "greet",
      command: "/bin/echo",
      // Turns checked input into the exact list of arguments.
      argsSchema: z
        .strictObject({ who: z.string().regex(/^[a-z]+$/) })
        .transform(({ who }) => ["hello", who]),
      env: {}, // Leave this out and the program sees your whole environment.
    },
  ],
  timeoutMs: 5_000,
});

const result = await tools.run("greet", { who: "world" });
console.log(result.exitCode, result.stdout.trim());

await tools
  .run("greet", { who: "$(id)" })
  .catch((e) => console.log("bad input:", e.name));
await tools.run("rm", {}).catch((e) => console.log("not listed:", e.name));

// Two steps: show the exact command to a person, then run it once.
const approval = await tools.propose("greet", { who: "team" });
console.log("to approve:", approval.command, approval.args.join(" "));
console.log((await tools.execute(approval)).stdout.trim());
await tools.execute(approval).catch((e) => console.log("second time:", e.name));
```

Prints:

```text
0 hello world
bad input: ValidationError
not listed: NotFoundError
to approve: /bin/echo hello team
hello team
second time: NotFoundError
```

## What it gives you

- `createToolExec`: `run` looks up the name, checks the input with your [Zod](https://www.npmjs.com/package/zod) schema, and starts the program. An unknown name or bad input throws before anything starts.
- `ToolExec.propose`, `ToolExec.execute`, `ToolExec.reject`: the two-step way. An approval works once and expires after 15 minutes. It stops working if the command, its folder, its `env`, its `policyVersion` or the resulting arguments change.
- `CommandSpec`: one list entry. Arguments go to the program as a list through `execFile`, without a shell, so `;`, `|` and `$(...)` are plain text.
- `ExecResult`: command, arguments, exit code, output, time, and the reason you passed in.
- `createToolProposer`: only the lookup and the input check. It works in a browser.
- `ToolApprovalStore`, `createMemoryApprovalStore`: where open approvals wait. Write your own to keep them in a database.

## What it does not do

- There is no sandbox on Linux, macOS or Windows, and no warning about it. A started program runs as the same user as your app. It can use the same files, the network and other programs. `cwd` is only the folder it starts in. If you need isolation, run your whole app in a container or a virtual machine.
- It does not hide your secrets by default. Without `env`, the program gets every environment variable of your process. With `env`, it gets only what you list, so add `PATH` if it needs one.
- It cannot fix a loose schema. `z.array(z.string())` on `git` or `find` lets the caller pick options that run other programs (`find -exec`). Allow fixed words and narrow values.
- It has no "needs approval" setting. `run` works for every listed command. Do not give the agent `run` if a person must approve.
- It does not check who approves. Anyone who can pass the approval to `execute` can run it. Sign-in and the approval screen are yours.
- The default approval store is in memory: up to 1,000 open approvals, lost on restart.
- The timeout (30 seconds by default) sends a stop signal to that one program. Programs it started keep running, and a program that ignores the signal keeps your call waiting until it exits. One that catches the signal and ends cleanly is still reported as failed.
- Exit code `-1` can mean: could not start, timed out, killed, or more than 10 MB of output. The result does not say which.
- Output is cut at 65,536 characters each for `stdout` and `stderr`, without a mark. There is no streaming and no input: a program that waits for input runs until the timeout.
- Results are returned, not stored. Write your own log.
- Each command name must appear once in the list. Combine two rules for one program, or give them separate names.

## Where it runs

- `@caisson-sh/tool-exec`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/tool-exec/browser`: Node, Bun and browsers. It has `createToolProposer` and its types.
- It needs no service or database. The example uses `/bin/echo`, so it needs Linux or macOS.

## Status

Version 0.5.0, not released yet. npm has 0.4.1, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
