# @caisson-sh/kernel

A toolbox of small helpers for TypeScript servers: errors that become HTTP answers, strict input checks, secret comparison, URL checks, removing secrets from logs, and a log that shows later edits. Most other Caisson packages are built on it, and you can use any part alone.

## Install

```sh
npm install @caisson-sh/kernel zod
```

The main entry also works in a browser. The `/node` entry, used below, runs on a server (Node or Bun) only.

## Example

A handler that saves a webhook address typed in by a customer. It checks the caller, the body and the address, and turns every failure into an answer you can send:

```ts
import { z } from "zod";
import {
  assertSafePublicUrl,
  parseStrict,
  strictObject,
  toErrorResponse,
  verifyBearer,
} from "@caisson-sh/kernel/node";

const newWebhook = strictObject({ url: z.string().max(500) });

function addWebhook(authorization: string | null, body: unknown) {
  try {
    verifyBearer(authorization, "demo-token"); // in an app, from your secret store
    const { url } = parseStrict(newWebhook, body);
    assertSafePublicUrl(url);
    return { status: 201, body: { saved: url } };
  } catch (error) {
    return toErrorResponse(error);
  }
}

const token = "Bearer demo-token";
for (const { status, body } of [
  addWebhook(token, { url: "https://hooks.example.com/in" }),
  addWebhook("Bearer guess", { url: "https://hooks.example.com/in" }),
  addWebhook(token, { url: "https://169.254.169.254/latest" }),
]) {
  console.log(status, JSON.stringify(body));
}
```

Prints:

```text
201 {"saved":"https://hooks.example.com/in"}
401 {"error":{"code":"unauthenticated","message":"Invalid bearer token"}}
400 {"error":{"code":"validation_error","message":"URL rejected: private/loopback host","details":{"host":"169.254.169.254"}}}
```

A log where each entry includes the hash of the one before, so a later edit shows:

```ts
import { anchorChain, buildChain, verifyChain } from "@caisson-sh/kernel/node";

const log = buildChain([
  { user: "user_1", action: "login" },
  { user: "user_1", action: "export" },
  { user: "user_2", action: "delete" },
]);
const anchor = anchorChain(log); // length and last hash: keep it somewhere else

const edited = log.map((entry) =>
  entry.seq === 1
    ? { ...entry, payload: { user: "user_2", action: "export" } }
    : entry,
);
console.log("edited:", JSON.stringify(verifyChain(edited)));
console.log("end cut off:", JSON.stringify(verifyChain(log.slice(0, 2))));
console.log(
  "end cut off, with anchor:",
  JSON.stringify(verifyChain(log.slice(0, 2), anchor)),
);
```

Prints:

```text
edited: {"valid":false,"brokenAt":1}
end cut off: {"valid":true,"brokenAt":null}
end cut off, with anchor: {"valid":false,"brokenAt":2}
```

## What it gives you

From the main entry:

- `CaissonError` with `ValidationError`, `AuthnError`, `AuthzError`, `NotFoundError`, `ConflictError`, `RateLimitError` and more: errors with a fixed code and HTTP status.
- `toErrorResponse`: turns anything thrown into a status and a JSON body. Errors of other kinds become a plain 500 without their message.
- `strictObject`, `parseStrict`: [Zod](https://www.npmjs.com/package/zod) objects that refuse unknown fields, and a parse that throws `ValidationError`.
- `loadConfig`: checks your environment variables at start. The error names the wrong variables, not their values.
- `fetchWithTimeout`: `fetch` that gives up when no answer starts within 10 seconds, or the time you set. The body may take longer.
- `scrubForEgress`, `scrubDeep`: replace known kinds of credentials in text, and personal or secret fields in objects, before you log or send them.
- `asCents`, `asCredits`: money types that TypeScript does not let you mix up. They throw on fractions and negative numbers.

From `/node`, which also has everything above:

- `verifyBearer`, `safeEqualFixed`, `safeEqualVariable`: compare tokens and secrets without leaking through timing where they differ.
- `assertSafePublicUrl`, `ssrfGuardedFetch`: refuse addresses that are not https or point into a private network. `ssrfGuardedFetch` also looks up the host name and refuses redirects.
- `buildChain`, `anchorChain`, `verifyChain`: the hash-linked log from the example.

## What it does not do

- `toErrorResponse` does not hide the text of a `CaissonError`. Message and details go to the client, also for `ConfigError`. Keep internal facts out of them. It does not log anything either, so log the original yourself.
- It does not turn a Postgres duplicate-key error into a 409. Test with `isUniqueViolation` and throw `ConflictError`.
- `loadConfig` does not work with `strictObject` on the real environment, because other variables are always there. Use `z.object`.
- Scrubbing does not find every secret. `scrubForEgress` knows a list of patterns, such as private keys, `name=value` pairs, passwords in URLs and some token formats. It misses secrets without a telling name, flags such as `--password x`, XML, and values that run over several quoted lines.
- `scrubDeep` returns plain JSON data: a date becomes text, a map an object and a set a list. It goes by field names, so `inputTokens` is removed too.
- `assertSafePublicUrl` reads only the text of the address. It does not look up the name. `ssrfGuardedFetch` does, but the name is looked up again when connecting, so someone who controls the DNS can still switch it in between. Keep a network firewall as well.
- The log functions store nothing. Without an anchor kept outside your database, nobody can tell that the end was cut off or that everything was rebuilt. [audit-worm](../audit-worm/README.md) can store both.
- `OtelPostgresEventSink` does not write to Postgres. It sends each event to an OpenTelemetry collector over HTTP, without retry or login, and throws if that fails. It hides secret fields by name, and in text the same patterns as `scrubForEgress`.
- The `caisson-gate` command is a check for the Caisson repository. It does not work in your project.

## Where it runs

- `@caisson-sh/kernel`: Node, Bun and browsers. In a browser, pass the values to `loadConfig` yourself.
- `@caisson-sh/kernel/node`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/kernel/crypto`: Node and Bun. Only the secret comparisons.
- `@caisson-sh/kernel/evidence`: Node and Bun. Builds the evidence files that [verify-pack](../verify-pack/README.md) checks.
- `@caisson-sh/kernel/browser`: Node, Bun and browsers. Errors, schemas and `scrubForEgress`, without configuration or network code.
- `@caisson-sh/kernel/audit-verify`: Node, Bun and browsers. Async versions of the log functions, such as `verifyChainAsync`.
- `@caisson-sh/kernel/redact`: Node, Bun and browsers. Hides credential fields in an object by name.
- `@caisson-sh/kernel/fetch`: Node, Bun and browsers. Only `fetchWithTimeout`.
- It needs no service or database. It installs `zod`.

## Status

Version 0.11.0, not released yet. npm has 0.10.2, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
