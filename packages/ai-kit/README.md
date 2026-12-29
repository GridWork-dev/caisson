# @caisson-sh/ai-kit

One function for AI model calls in an app with paying customers: it checks the text, takes the estimated price from the customer's credits, calls the model through the [AI SDK](https://www.npmjs.com/package/ai), then corrects the charge. It joins [ai-config](../ai-config/README.md) (which model), [ai-meter](../ai-meter/README.md) (credits and spend cap), [guardrails](../guardrails/README.md) (text checks) and [prompt-registry](../prompt-registry/README.md) (stored prompts).

## Install

```sh
npm install @caisson-sh/ai-kit
# used by the example
npm install ai @caisson-sh/ai-config @caisson-sh/ai-meter @caisson-sh/credits @caisson-sh/guardrails @caisson-sh/kernel @caisson-sh/tenancy-rls @electric-sql/pglite
```

Runs on a server (Node or Bun), not in a browser.

## Example

The model here is a stand-in from the AI SDK's test tools, so this needs no key. [PGlite](https://www.npmjs.com/package/@electric-sql/pglite) is a Postgres that runs inside your process.

```ts
import { PGlite } from "@electric-sql/pglite";
import { MockLanguageModelV4 } from "ai/test";
import type { AiSettings } from "@caisson-sh/ai-config";
import { infer } from "@caisson-sh/ai-kit";
import { AI_METER_SCHEMA_SQL } from "@caisson-sh/ai-meter";
import * as credits from "@caisson-sh/credits";
import { localModerator } from "@caisson-sh/guardrails";
import { asCredits, InMemoryEventSink } from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";

const db = new PGlite();
await db.exec("CREATE ROLE app NOLOGIN");
await db.exec(credits.CREDIT_SCHEMA_SQL);
await db.exec(credits.CREDIT_ROUNDING_MIGRATION_SQL);
await db.exec(credits.CREDIT_EXPIRY_MIGRATION_SQL);
await db.exec(credits.GRANT_CONSUMPTION_MIGRATION_SQL);
await db.exec(AI_METER_SCHEMA_SQL);
const accountId = "acct-1";
await withTenant(db, accountId, (tx) =>
  credits.grant(tx, {
    accountId,
    amount: asCredits(100),
    eventType: "purchase",
    sourceEventId: "order-1",
  }),
);

const standIn = new MockLanguageModelV4({
  doGenerate: {
    content: [{ type: "text", text: "Thanks, a reply is on its way." }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 3000, text: 3000, reasoning: 0 },
    },
    warnings: [],
  },
});
const settings: AiSettings = {
  defaultLane: "chat",
  lanes: {
    chat: {
      provider: "openai",
      model: "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY",
    },
  },
};
const guard = {
  policy: {
    policyName: "chat",
    moderator: localModerator([]),
    pii: { mode: "mask" as const },
  },
  runtime: { tenantId: accountId, sink: new InMemoryEventSink() },
};
const messages = [
  { role: "user" as const, content: "Answer ann@example.com, please." },
];
const options = {
  tx: db,
  accountId,
  settings,
  guard,
  resolveModel: () => standIn,
  maxOutputTokens: 8000,
};
const result = await infer("chat", { messages }, options);

console.log("model saw:", result.messages[0]?.content);
console.log("answer:", result.text);
console.log(
  "held",
  result.reserved.reservedCredits,
  "paid",
  result.reconciled.actualCredits,
);
await db.close();
```

Prints:

```text
model saw: Answer [EMAIL], please.
answer: Thanks, a reply is on its way.
held 5 paid 2
```

For real calls, set `resolveModel` to `buildRegistryResolver(settings, defaultProviders(settings))`.

## What it gives you

- `infer`, `inferStream`: one call from start to end, with the answer whole or in pieces. Both throw before the model is called if the text is blocked, the balance is too low or the spend cap was reached.
- `structuredGenerate`: parses the answer as JSON and checks it with your Zod schema. It throws if either fails.
- `embed`, `embedMany`: embedding calls (text turned into numbers for search), charged the same way.
- `runToolLoop`: lets the model use your functions, with a step limit and a credit budget. Look at `status`: most failures return `"failed"` and do not throw.
- `approveToolCall`, `denyToolCall`, `resumeToolLoop`: a person decides before a marked function runs. An approval only adds a job to your queue. Your worker then calls `resumeToolLoop`.
- `putTenantProviderKey`, `buildByokResolver`: let customers use their own provider key, stored encrypted.

## What it does not do

- Only five models have a built-in price, dated 2026-07-06. Any other throws `ConfigError` until you pass your own list as `meter.priceBook`. There is no spend cap until you add one, and the call that reaches it still runs.
- Use a new `callId` for every try, or leave it out. A used one throws `ConflictError` before the model is called. Never take it from a client.
- A failed or aborted `infer` is refunded in full, even if the provider bills you. A blocked answer is charged.
- For lanes with `keySource: "tenant"` (the customer's own key), use `buildByokResolver`. `buildRegistryResolver` and `buildEmbeddingRegistryResolver` refuse such lanes. `runToolLoop` and `resumeToolLoop` take no credits for them.
- `defaultProviders` makes one connection per lane. If a key variable is not set, some providers use their usual one, such as `OPENAI_API_KEY`.
- `ollama` and `local` need a public `https` address, unless you set `allowPrivateBaseUrl: true` on the lane. Cloud metadata and link-local addresses stay blocked.
- The text checks are simple patterns with [known gaps](../guardrails/README.md). `embed` and `embedMany` check nothing.
- `inferStream` passes pieces on before the finished answer is checked. A blocked answer has already been shown when `settled` rejects.
- `runToolLoop` checks only the first prompt and the final answer, not what your functions return.
- The `tokenize` mode swaps personal data for placeholders and puts it back into the answer. `runToolLoop` and `resumeToolLoop` refuse this mode with `ConfigError`.
- `structuredGenerate` does not tell the model about your schema, and does not try again.
- A `runId` works once per log: a second `runToolLoop` with it returns `failed`. If the process stops after `resumeToolLoop` took an approval, close the run with `runState.finish(runId)`.
- The 60-second limit covers the wait for the first answer of the provider, not a stream that stalls later. Pass an `abortSignal` for that.
- `embed` and `embedMany` throw `OrphanedReservationError` if the credits do not cover the real cost.

## Where it runs

- `@caisson-sh/ai-kit`: Node and Bun.
- Postgres, with a role named `app` that is not a superuser and the SQL from the example, in that order. Stored customer keys also need `TENANT_AI_CREDENTIAL_SCHEMA_SQL`, and stored prompts the table from prompt-registry.

## Status

Version 0.7.0, not released yet. npm has 0.6.6, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
