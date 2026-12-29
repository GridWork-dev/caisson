# @caisson-sh/local-privacy

Blocks web requests to hosts you did not list, for TypeScript apps that want to keep data on the device. It only sees requests you send through it.

## Install

```sh
npm install @caisson-sh/local-privacy
```

## Example

```ts
import { createEgressGuard, localOnlyPolicy } from "@caisson-sh/local-privacy";

const guard = createEgressGuard(
  localOnlyPolicy([{ host: "models.example", kind: "model-fetch" }]),
);

const url = guard.assertAllowed("https://models.example/small.onnx");
console.log("allowed:", url.hostname);

const requests = [
  "https://tracker.example/collect", // not on the list
  "https://cdn.models.example/small.onnx", // a subdomain is another host
  "http://models.example/small.onnx", // not https
];
for (const request of requests) {
  await guard
    .fetch(request)
    .catch((e) => console.log("blocked:", request, e.name));
}

// The right host, but listed for downloads and not for sending prompts.
await guard
  .fetchAs("rented-backend", "https://models.example/complete", {
    method: "POST",
  })
  .catch((e) => console.log("wrong purpose:", e.name));
```

Prints:

```text
allowed: models.example
blocked: https://tracker.example/collect AuthzError
blocked: https://cdn.models.example/small.onnx AuthzError
blocked: http://models.example/small.onnx AuthzError
wrong purpose: AuthzError
```

The blocked calls throw before any connection opens.

## What it gives you

- `createEgressGuard`, `EgressGuard`: a `fetch` that first checks the address against your list, then sends the request.
- `EgressGuard.fetchAs`: the same, and the host must be listed for this purpose: `model-fetch` (downloading a model) or `rented-backend` (a hosted model you send text to).
- `EgressGuard.guardedFetch`: the same check as a plain function, for libraries that let you replace their `fetch`.
- `localOnlyPolicy`, `ZERO_EGRESS_POLICY`: a list with your hosts, or an empty list that blocks every host.
- `parsePrivacyPolicy`: checks a list that comes from a config file. An unknown key, a wildcard or a full address instead of a host name throws a `ValidationError`.
- `createPrivacyDecisionGuard`, `PrivacyDecisionGuard`: only the check, with no way to send anything.

## What it does not do

It sees calls to `fetch`, `fetchAs` and `guardedFetch` on the guard. It does not see anything else:

- The normal `fetch`, `node:http`, WebSockets, database drivers, DNS lookups, child processes and other libraries go out as before. It does not replace the global `fetch`. To block those too, use a firewall or a container without network.
- What you send. A listed host may get any path, port, method and data.

Other limits:

- `fetch` and `guardedFetch` accept a host listed for either purpose. Only `fetchAs` checks the purpose.
- Redirects are followed only for GET and HEAD, only to hosts on your list, and at most 10 in a row. Any other redirect throws. Some download hosts redirect to a second host, so list that one too. In a browser every redirect throws, because the browser hides where it leads.
- A host has one purpose. If you list it twice, the last entry counts.
- Host names must match exactly, at most 16 of them. Wildcards and IPv6 addresses are not accepted.
- The timeout (10 seconds by default) ends when the response starts. A body that stalls is not stopped.
- It keeps no log and no count of blocked calls. You get the thrown error, which names the host and not the full address.

## Where it runs

- `@caisson-sh/local-privacy`: Node, Bun and browsers.
- `@caisson-sh/local-privacy/browser`: the same places, with the lists and `PrivacyDecisionGuard` but without the `fetch` that sends.
- It needs no service, account or peer dependency.

## Status

Version 0.3.0, as on npm. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
