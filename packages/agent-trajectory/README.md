# @caisson-sh/agent-trajectory

An append-only log of what an AI agent did in one run (steps, model calls, tool calls, approvals, token use), in memory or in Postgres, for TypeScript developers who want to replay and count runs later.

Four packages belong together. [agent-runner](../agent-runner/README.md) starts a coding agent and can write its run to this log: start there. Use this package directly when you have your own agent loop. [agent-kernel](../agent-kernel/README.md) holds checked definitions of agents, skills and rules. [agent-dev](../agent-dev/README.md) writes those definitions out as files for coding tools, and needs Bun.

## Install

```sh
npm install @caisson-sh/agent-trajectory
```

For the Postgres example below, also install `@caisson-sh/tenancy-rls`. Runs on a server (Node or Bun). For browsers there is `@caisson-sh/agent-trajectory/browser`.

## Example

```ts
import { createHash, randomUUID } from "node:crypto";
import {
  createMemoryTrajectoryStore,
  project,
  type TrajectoryEvent,
} from "@caisson-sh/agent-trajectory";

// The log takes a hash and a length for prompts, never the text.
const hash = (text: string) => ({
  digest: createHash("sha256").update(text).digest("hex"),
  byteLength: Buffer.byteLength(text),
});
const next = (seq: number) => ({
  eventId: randomUUID(),
  runId: "run-1",
  seq,
  version: 1,
  occurredAt: new Date().toISOString(),
});

const log = createMemoryTrajectoryStore();
const started: TrajectoryEvent = {
  ...next(0),
  kind: "run.started",
  payload: { agentId: "demo", input: hash("Fix the login bug") },
};
await log.append(started);
await log.append(started); // a retry of the same event changes nothing
await log.append({
  ...next(1),
  kind: "step.started",
  payload: { stepId: "s1", depth: 0 },
});
await log.append({
  ...next(2),
  kind: "step.finished",
  payload: { stepId: "s1", status: "ok" },
});
await log.append({
  ...next(3),
  kind: "run.finished",
  payload: { status: "completed" },
});

await log
  .append({ ...next(3), kind: "run.finished", payload: { status: "failed" } })
  .catch((error: Error) => console.log("refused:", error.message));

const run = project(await log.read("run-1"));
console.log(
  run.status,
  run.steps.map((step) => `${step.stepId}=${step.status}`).join(" "),
);
```

Prints:

```text
refused: append-only: seq already recorded with different content
completed s1=ok
```

In Postgres, one log per tenant (one customer's data). This needs a database with the SQL files below applied:

```ts
import { createPgTrajectoryStore } from "@caisson-sh/agent-trajectory";
import { createPgPool, createPgTransactor } from "@caisson-sh/tenancy-rls";

const url = process.env["DATABASE_URL"];
if (!url) throw new Error("DATABASE_URL is not set");
const database = createPgTransactor(createPgPool(url));

export const logFor = (tenantId: string) =>
  createPgTrajectoryStore(database, tenantId);
```

## What it gives you

- `TrajectoryEvent`, `EVENT_KINDS`: the eleven event types. Unknown fields and fractional token counts are rejected.
- `createMemoryTrajectoryStore`, `createPgTrajectoryStore`: `append` and `read`. A skipped number or a changed event throws.
- `project`, `projectToolCalls`: turn the events into a run status with steps and token totals, or a list of tool calls with approval and result.
- `createMemoryRunStateStore`, `createPgRunStateStore`: pause a run until someone approves a tool call. `claimResume` hands the saved state to one caller, and a second call throws. The Postgres version encrypts that state.
- `parseClaudeTranscript`: reads token counts from a Claude Code transcript. The `/usage` entry adds `parseCodexRollout` for Codex and `priceUsage` for cost in credits (whole cost units).

## What it does not do

- It does not control the agent. `tool.approved` and `tool.denied` are notes. The log accepts a tool result without an approval, so your loop has to wait for the decision.
- It does not check who approves. `approve` and `deny` trust the caller, and they do not write to the log.
- It does not keep your texts. You make the hash and store the text yourself. Nothing checks that they match. Fields such as `reason`, `label` and `actor` take any text, so keep secrets out of them.
- `billingStatus` is the word of whoever writes the event. The log only checks that credits above zero come with `metered` or `priced`.
- The memory stores lose everything on exit.
- For Postgres, run `CREATE ROLE app NOLOGIN` and `GRANT app TO` your login role, then apply the files in `node_modules/@caisson-sh/agent-trajectory/src/migrations/` once, in order. File 0003 erases any paused state that is already stored.
- The `app` role cannot change or delete events, but the owner of the database can. There is no hash chain, so such an edit does not show.
- In Postgres a run id must be unique across all tenants, so use random ones.
- `parseClaudeTranscript` counts each `message.id` once and adds tokens written to the cache to the input. `parseCodexRollout` skips repeated totals.
- `priceUsage` knows four model names: `claude-sonnet-4-5-20250929`, `claude-sonnet-4-5-20250514`, `claude-3-5-haiku-20241022` and `gpt-4o-mini-2024-07-18`. The names must match exactly. Any other model gets no cost.

## Where it runs

- `@caisson-sh/agent-trajectory`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/agent-trajectory/browser`: also browsers. It has everything except the two Postgres stores and the `/usage` functions.
- `@caisson-sh/agent-trajectory/usage`: Node and Bun, not a browser.
- Postgres is needed only for the two Postgres stores. `createPgRunStateStore` also needs a key from [field-crypto](../field-crypto/README.md). No peer dependencies.

## Status

Version 0.7.0, not released yet. npm has 0.6.2, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
