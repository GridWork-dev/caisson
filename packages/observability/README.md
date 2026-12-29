# @caisson-sh/observability

Starts OpenTelemetry with one call and sends traces and log lines to the collector you name, for TypeScript servers. Without an address it does nothing.

## Install

```sh
npm install @caisson-sh/observability
```

Runs on a server (Node or Bun), not in a browser.

## Example

```ts
import {
  initObservability,
  shutdownObservability,
  withRequestSpan,
} from "@caisson-sh/observability";

// The demo keeps what would be sent. In an app, leave out both exporters and `instrumentations`.
const spans: string[] = [];
const logs: string[] = [];

initObservability({
  endpoint: "https://collector.example.com",
  serviceName: "shop",
  instrumentations: [],
  exporter: {
    export(batch, done) {
      for (const span of batch) spans.push(`span: ${span.name}`);
      done({ code: 0 });
    },
    shutdown: async () => {},
  },
  logExporter: {
    export(batch, done) {
      for (const record of batch) logs.push(`log: ${String(record.body)}`);
      done({ code: 0 });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  },
});

const handler = withRequestSpan(async () => new Response("ok"));
await handler(new Request("https://shop.example.com/users/42"));
process.stdout.write("login user=ann@example.com Bearer abc123\n");

await shutdownObservability();
console.log([...spans, ...logs].join("\n"));
```

Prints:

```text
login user=ann@example.com Bearer abc123
span: GET /users/:id
log: [observability] OTel SDK started (service=shop)
log: login user=ann@example.com Bearer [REDACTED]
```

The token is gone from the log line, the email address is not. In an app, set `OTEL_EXPORTER_OTLP_ENDPOINT` and call `initObservability()` before you load `pg` or `node:http`.

## What it gives you

- `initObservability`: starts traces and logs. It returns `{ active: false }` and starts nothing when no address is set.
- `shutdownObservability`: sends what is waiting and stops. Call it before your process ends.
- `withRequestSpan`: records one span (a timed step) per request for a `(Request) => Promise<Response>` handler, such as one for `Bun.serve`. It skips the path `/health`.
- `scrubPath`: replaces numbers, UUIDs, plain email addresses and long tokens in a path with `:id`.
- `scrubAttributes`, `isSensitiveAttributeKey`, `ScrubbingSpanProcessor`: the masking, for your own OpenTelemetry setup.

## What it does not do

Once an address is set, this leaves your machine:

- Every line your process writes to stdout and stderr. Only `Bearer <token>` is masked. Under Bun, `console.log` is not picked up, but `process.stdout.write` is.
- Traces. A span attribute is masked when its name looks like a secret or personal data (`password`, `user.email`), or when its value is a `Bearer` token or a `Basic` password. Of an address only the path is sent, with ids as `:id`. Query strings, error messages and stack traces are masked. Everything else goes out as it is, SQL text included.

So keep secrets and personal data out of logs, errors, addresses and arguments. Also:

- There is no option to turn off only the log lines. Pass a `logExporter` that does nothing.
- `scrubPath` misses names and tokens without a digit. Pass your route (`/users/:id`) to `withRequestSpan` as the second argument.
- `withRequestSpan` does not continue a trace that the caller started, and it marks its span as internal, not as a server span.
- Start it once per process. After a shutdown, a second start sends no traces.
- It says nothing when sending fails while your app runs. If the collector is down at the end, `shutdownObservability` throws after some seconds, so catch that.
- It stores nothing and has no dashboard. You run or rent the collector.

## Where it runs

- `@caisson-sh/observability`: Node and Bun. It does not work in a browser bundle. You need a collector that accepts OTLP (the OpenTelemetry protocol) over HTTP.
- Node: `fetch` and `pg` are recorded on their own. `node:http` is recorded only when it is loaded with `require`. With `import`, Node also needs OpenTelemetry's loader hook.
- Bun: `pg` is recorded on its own. `Bun.serve` and `fetch` are not, so use `withRequestSpan`.

## Status

Version 0.4.0, not released yet. npm has 0.3.10, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
