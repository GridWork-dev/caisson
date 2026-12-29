# Changelog of @caisson-sh/ai-kit

## 0.7.0 (not released yet)

- Fix personal-data placeholder scoping, provider routing, call-id billing, and tool-loop checks.
- **Reused `callId`s:** repeating a settled `callId` in `infer`, `inferStream`, `embed`, `embedMany`, or `runToolLoop` model and tool steps throws `ConflictError` (or stops the loop with `call-id-conflict`) before calling the provider or tool. A retry after a crash while a credit hold is still open finishes the call and settles once.
- **Per-lane providers:** `defaultProviders` now stores clients under `lane:<name>` so lanes sharing a provider with different hosts or keys stay separate, while explicit provider overrides (`{ ...defaultProviders(settings), openai: proxy }`) continue to take effect when unambiguous.
- **Tenant matching:** `guard.runtime.tenantId` and `policy.pii.ctx.tenantId` must match `accountId`, or the call throws `ConfigError`.
- **Customer-key lanes:** `buildRegistryResolver` and `buildEmbeddingRegistryResolver` refuse `keySource: "tenant"` lanes so they never fall back to the app's key. `runToolLoop` and `resumeToolLoop` forward `keySource` so customer-key lanes charge zero credits.
- **Personal data in `tokenize` mode:** placeholders are unique per call and tenant, reused when the same value appears twice in one call, and restored across split stream chunks and stopped streams (with credit holds settled even if the key context closes first). Because placeholders differ on each call, prompt digests change on every call and provider prompt caching does not hit. `runToolLoop` and `resumeToolLoop` refuse `tokenize` mode with `ConfigError`.
- **Tool loop and embeddings:** tool calls with arguments that failed their schema are stopped before parking or running; cut-off, refused, or errored answers (`length`, `content-filter`, `error`) stop the run as failed instead of `completed`; answers ending with `other` and tool calls run those tools; tool outputs are converted to JSON (`undefined` becomes `null`, `Date` becomes an ISO string, `Map` and `Set` become `{}`); `resumeToolLoop` checks lane and price settings before claiming approval and closes the run on an unreadable snapshot; `denyToolCall` retries write missing audit events; MCP `run_start` records guardrail blocks under the caller's tenant and omits raw error text from the response; `embed` and `embedMany` throw `OrphanedReservationError` if settlement exceeds remaining credits.
- **Self-hosted addresses:** private and plain-HTTP hosts remain blocked by default; set `allowPrivateBaseUrl: true` on a `local` or `ollama` lane to allow loopback or private hosts (cloud metadata, link-local addresses, and 3xx redirects remain blocked).
- Update the Model Context Protocol SDK used by the test suite to 1.31. Development-only: the
  published package's runtime is unchanged.

What to do:

- Pass a fresh `callId` for each new call, or omit it. After a crash, try again with the same `callId`, so you are not charged twice.
- Read `defaultProviders(settings)["lane:<name>"]` instead of `.openai`. If lanes share a provider but use different hosts or keys, remove your own `openai` entry and add one entry per lane, `lane:<name>`.
- Set `guard.runtime.tenantId` and `policy.pii.ctx.tenantId` to `accountId`.
- For cut-off answers, raise `maxOutputTokens` (if omitted, the provider's own limit applies; 1,024 is only what is held).
- In the tool loop, use `mask` or `hash` instead of `tokenize`.
- Add `"call-id-conflict"` to any `switch` over `ToolLoopFailureCode`.
- Finish or deny runs parked before this update so bad arguments stored earlier cannot run after approval.
- Read the full error text of an MCP run from the `mcp.run_failed` event.
- Use `buildByokResolver` for customer-key chat lanes (there is no customer-key embedding resolver yet).
- Set `allowPrivateBaseUrl: true` on `local` or `ollama` lanes that target private or HTTP addresses.
- Where you catch `InsufficientCreditsError` around `embed` or `embedMany`, catch `OrphanedReservationError` too.
- Return plain objects, arrays, and text from tools. Turn a `Map` or `Set` into an array first.
- Update with `@caisson-sh/ai-config` 0.4.0, `@caisson-sh/agent-trajectory` 0.7.0, and `@caisson-sh/ai-meter` 1.2.0.

Earlier versions: see the changelog inside the package on npm.
