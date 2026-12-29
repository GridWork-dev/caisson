# @caisson-sh/agent-kernel

Checked definitions for coding agents, skills and rules, plus a fixed order of work steps you can guard and record, for TypeScript developers who build their own agent tooling. It does not run an agent.

Four packages belong together. [agent-runner](../agent-runner/README.md) starts a coding agent and watches it: start there. [agent-trajectory](../agent-trajectory/README.md) is the event log it can write to. This package holds the definitions and the step order. [agent-dev](../agent-dev/README.md) writes the definitions out as files for coding tools, and needs Bun.

## Install

```sh
npm install @caisson-sh/agent-kernel
```

Runs on a server (Node or Bun). For browsers there is `@caisson-sh/agent-kernel/browser`.

## Example

```ts
import {
  AuditedLifecycle,
  InMemoryAuditLifecycleStore,
  defineAgent,
  defineRule,
  evaluateGuards,
  predicateGuard,
  validateArtifactSet,
} from "@caisson-sh/agent-kernel";

const rule = defineRule({
  name: "no-any",
  description: "Do not use the any type.",
  severity: "error",
});
const agent = defineAgent({
  name: "reviewer",
  description: "Reviews a diff.",
  capabilities: ["code_review"],
  tools: ["read", "grep"],
  whenToInvoke: "Before a change ships.",
  dependencies: ["no-any"],
});
console.log("links:", validateArtifactSet([rule, agent]).join(", "));

const needsReview = predicateGuard<{ reviewed: boolean }>(
  (step) => step.to !== "ship" || step.context.reviewed,
  "not reviewed yet",
);
const history = new AuditedLifecycle({
  store: new InMemoryAuditLifecycleStore(),
  audited: true,
});
await history.record("spec", "plan");

const decision = evaluateGuards([needsReview], {
  from: "eval",
  to: "ship",
  context: { reviewed: false },
});
console.log("ship:", decision.decision);
await history
  .record("eval", "ship", decision)
  .catch((error: Error) => console.log(error.message));
console.log("steps recorded:", (await history.snapshot()).entries.length);
```

Prints:

```text
links: reviewer->no-any
ship: deny
Cannot record a vetoed lifecycle transition
steps recorded: 1
```

## What it gives you

- `defineAgent`, `defineSkill`, `defineRule`: build one definition. A wrong or unknown field throws.
- `parseArtifact`: the same check for data you read from a file or a request.
- `validateArtifactSet`: checks a whole set. It throws if a definition depends on a name that is not in the set.
- `transition`, `canTransition`, `runLifecycle`: the seven steps `spec`, `plan`, `execute`, `verify`, `sweep`, `eval`, `ship`. `transition` and `runLifecycle` throw on a step out of order. `verify` may go back to `plan`, and `sweep` may skip `eval`.
- `predicateGuard`, `evaluateGuards`: your own conditions for a step. The first refusal wins, and a guard that throws counts as a refusal.
- `HookDispatcher`, `commandHandler`: when you call `dispatch`, run your functions or a fixed command around a step.
- `AuditedLifecycle`: records steps in a hash chain (each entry includes the hash of the one before), so `verify()` finds an entry that was edited later.
- `makeRedactingLogger`: writes events as JSON lines, with known secret formats and the values of sensitive fields replaced.

## What it does not do

- It does not control an agent. `tools`, `capabilities`, `severity`, `activation` and `whenToInvoke` are only declared. Nothing here stops an agent from using a tool that is not listed. To limit commands, see [tool-exec](../tool-exec/README.md).
- `validateArtifactSet` does not notice two definitions with the same name, or definitions that depend on each other in a circle.
- `AuditedLifecycle` starts at `spec`, and each entry must continue from the last one. Runs may share a store one after another, when the last one has reached `ship`. Runs at the same time need one each.
- It records nothing unless you pass `audited: true`. Without it, `verify()` still reports a valid, empty history.
- `InMemoryAuditLifecycleStore` forgets everything on exit. Write your own store to keep the history. Your store needs `compareAndSwap(expectedTipHash, snapshot)`: return `false` and write nothing if the last entry has changed.
- `verify()` returns `{ valid, brokenAt }` and does not throw. To notice a history that was emptied or rebuilt, keep the `anchor` from the last `record` in another place and pass it in.
- A hook that throws does not stop the work, and neither does a `commandHandler` command that fails. Only a returned `deny` refuses, and your code has to read that result and stop.
- A `commandHandler` command gets your whole environment, secrets included, unless you set `env`.
- The logger does not find everything. An email address inside a sentence stays, while a harmless field such as `inputTokens` is blanked because of its name.
- You cannot add your own steps.

## Where it runs

- `@caisson-sh/agent-kernel`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/agent-kernel/browser`: also browsers. It has the definitions, the step order, the guards and the logger, but not `HookDispatcher`, `commandHandler` or `AuditedLifecycle`.
- No services and no peer dependencies.

## Status

Version 0.9.0, not released yet. npm has 0.8.1, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
