// The live provider transport. Maps each ai-config lane's provider name to a real Vercel AI SDK
// adapter — the ONLY place in the package graph a vendor SDK is imported (the gateway hides it
// behind `infer()`; base packages may never import one directly).
//
// This is the LIVE transport: the one path NOT exercised in CI. Every test injects a mock
// `LanguageModelV4` and never reaches a real adapter, so no provider key, model call, or network
// request happens in the test suite (the package's zero-live-call invariant). An adopter's BYOK key
// is read from the env var the lane NAMES (`apiKeyEnv`) — ai-config never reads the key itself; the
// SDK adapter does, here, at the edge. `openrouter`/`local`/`ollama` are OpenAI-API-compatible, so
// they ride `@ai-sdk/openai-compatible` — NOT `createOpenAI`: the OpenAI adapter defaults
// `languageModel()` to the RESPONSES API, so a registry-resolved live call would POST
// `{baseURL}/responses` (beta on OpenRouter, absent on Ollama) instead of `/chat/completions`. A
// live-only defect — every CI path injects a mock model, which is exactly why it survived.
//
// Fetch deadline: every factory below receives a `fetch` bound to `timeoutMs` instead of the
// ambient global fetch — without it a hung live call blocks the process unbounded, violating the
// repo-wide fetchWithTimeout floor (`identity/security.md`).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createAzure } from "@ai-sdk/azure";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderV4 } from "@ai-sdk/provider";
import {
  assertSafePublicUrl,
  fetchWithTimeout,
  ssrfGuardedFetch,
  ValidationError,
} from "@caisson-sh/kernel/node";
import type { AiSettings, ProviderConfig } from "@caisson-sh/ai-config";
import { laneProviderKey, providerTransportKey } from "./provider-key.ts";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
// Hardcoded default hosts for the three OpenAI-compatible named vendors — verified against each
// vendor's current docs (see the PR/changeset for citations).
const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const MISTRAL_BASE_URL = "https://api.mistral.ai/v1";
const TOGETHER_BASE_URL = "https://api.together.xyz/v1";

/** The deadline (ms) bound to a provider factory's outbound `fetch` when the caller does not
 *  override `timeoutMs` on {@link providerFor} / {@link defaultProviders}. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 60_000;

/**
 * Wrap `fetchWithTimeout` (`@caisson-sh/kernel`) to the AI-SDK's `fetch?: FetchFunction` option shape
 * (`typeof globalThis.fetch`). Every `create*` factory below is handed this instead of the ambient
 * global fetch, so a stalling live call aborts at `timeoutMs` instead of hanging the process.
 *
 * Exported (not just internal to {@link providerFor}) so `providers.test.ts` can prove the deadline
 * directly against a loopback stub — `providerFor`'s own `assertSafeBaseUrl` SSRF guard rejects any
 * local/loopback `baseUrl`, so a full provider→real-fetch round trip can never be exercised
 * locally; this is the one seam that IS testable without a live vendor call (the package's
 * zero-live-call invariant).
 */
export function timeoutFetch(timeoutMs: number): typeof fetch {
  // Two casts, both inert at runtime. (1) `fetchWithTimeout`'s declared param is
  // `string | URL` (narrower than `RequestInfo | URL`) — every SDK adapter here only ever calls it
  // with a string URL, and `fetch()` itself accepts a `Request` identically either way. (2) Bun's
  // ambient `typeof fetch` additionally requires a static `preconnect` method (a Bun-only fetch
  // extension) that no `@ai-sdk/*` adapter ever calls — the outer cast just satisfies the return
  // type's shape, not a real omission the SDK would notice.
  const withTimeout = (input: string | URL | Request, init?: RequestInit) =>
    fetchWithTimeout(input as string | URL, init, { timeoutMs });
  return withTimeout as typeof fetch;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.tencentyun.com",
  "metadata.azure.com",
  "metadata.azure.internal",
  "metadata.packet.net",
  "metadata.platformequinix.com",
]);

function isBlockedMetadataIpv4(
  a: number,
  b: number,
  c: number,
  d: number,
): boolean {
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local & AWS/GCP/Azure/DO/Oracle IMDS + ECS metadata
    (a === 100 && b === 100 && c === 100 && d === 200) || // Alibaba Cloud IMDS
    (a === 192 && b === 0 && c === 0 && d === 192) // Oracle Cloud IMDSv2
  );
}

function parseIpv4Octets(
  host: string,
): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m === null) return null;
  const parts = [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4]),
  ] as const;
  if (parts.some((n) => n < 0 || n > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function parseIpv6Hextets(bareIp: string): number[] | null {
  if (bareIp.includes("%")) return null;
  let working = bareIp.toLowerCase();
  const lastColon = working.lastIndexOf(":");
  if (lastColon === -1) return null;
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (v4 === null) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(Number.parseInt(tok, 16));
    }
    return nums;
  };
  const left = parseGroup(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroup(halves[1] ?? "") : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * True when `hostname` (from `URL.hostname` or `dns.lookup`) is a cloud metadata endpoint,
 * link-local address, unspecified address, or IPv6 representation embedding one.
 */
function isBlockedMetadataAddress(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host.endsWith(".metadata.google.internal") ||
    host.endsWith(".metadata.goog")
  ) {
    return true;
  }
  if (host.includes(":")) {
    // Reject zone indices or malformed IPv6 fail-closed.
    const h = parseIpv6Hextets(host);
    if (h === null) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // :: unspecified
    if ((h0 | h1 | h2 | h3 | h4 | h5 | h6 | h7) === 0) return true;
    // fe80::/10 link-local
    if ((h0 & 0xffc0) === 0xfe80) return true;
    // fd00:ec2::254 AWS IPv6 IMDS
    if (
      h0 === 0xfd00 &&
      h1 === 0x0ec2 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 0x0254
    ) {
      return true;
    }
    // ::ffff:0:0/96 IPv4-mapped (reject wholesale to prevent IPv4-mapped bypasses)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0xffff
    ) {
      return true;
    }
    // ::/96 IPv4-compatible (allow ::1 loopback, reject all other ::x:y)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      !(h6 === 0 && h7 === 1)
    ) {
      return true;
    }
    // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64 — inspect embedded IPv4 in h6:h7
    if (
      (h0 === 0x0064 &&
        h1 === 0xff9b &&
        h2 === 0 &&
        h3 === 0 &&
        h4 === 0 &&
        h5 === 0) ||
      (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001)
    ) {
      return isBlockedMetadataIpv4(
        (h6 >> 8) & 0xff,
        h6 & 0xff,
        (h7 >> 8) & 0xff,
        h7 & 0xff,
      );
    }
    // 2002::/16 6to4 — inspect embedded IPv4 in h1:h2
    if (h0 === 0x2002) {
      return isBlockedMetadataIpv4(
        (h1 >> 8) & 0xff,
        h1 & 0xff,
        (h2 >> 8) & 0xff,
        h2 & 0xff,
      );
    }
    return false;
  }
  const v4 = parseIpv4Octets(host);
  if (v4 === null) return false;
  return isBlockedMetadataIpv4(v4[0], v4[1], v4[2], v4[3]);
}

function assertSafeSelfHostedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("URL rejected: malformed URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError(
      "URL rejected: self-hosted baseUrl must use http: or https:",
      { scheme: url.protocol },
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ValidationError("URL rejected: credentials in URL");
  }
  if (isBlockedMetadataAddress(url.hostname)) {
    throw new ValidationError(
      "URL rejected: cloud metadata or link-local host is never permitted",
      { host: url.hostname },
    );
  }
  return url;
}

async function assertResolvedHostNotMetadata(hostname: string): Promise<void> {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (isIP(bare) !== 0) {
    if (isBlockedMetadataAddress(bare)) {
      throw new ValidationError(
        "URL rejected: cloud metadata or link-local host is never permitted",
        { host: hostname },
      );
    }
    return;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(bare, { all: true });
  } catch {
    throw new ValidationError("URL rejected: host did not resolve");
  }
  if (addresses.length === 0) {
    throw new ValidationError("URL rejected: host did not resolve");
  }
  for (const { address } of addresses) {
    if (isBlockedMetadataAddress(address)) {
      throw new ValidationError(
        "URL rejected: host resolves to a blocked cloud metadata or link-local address",
        { host: hostname },
      );
    }
  }
}

function selfHostedGuardedFetch(timeoutMs: number): typeof fetch {
  const guarded = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const target =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = assertSafeSelfHostedUrl(target);
    await assertResolvedHostNotMetadata(url.hostname);
    return fetchWithTimeout(
      input as string | URL,
      { ...init, redirect: "error" },
      { timeoutMs },
    );
  };
  return guarded as typeof fetch;
}

/**
 * Build the real provider instance for one lane config. The key is `keyOverride` when supplied (the
 * per-tenant BYOK path: a decrypted tenant key) else read from the env var the lane names
 * (`apiKeyEnv`). This package still never persists a key — it only reaches for the value at this
 * edge, to hand to the SDK adapter. `timeoutMs` (default {@link DEFAULT_PROVIDER_TIMEOUT_MS})
 * bounds the wait for response headers on every fetch this provider instance makes; for a body or
 * stream that stalls later, pass an `abortSignal`.
 */
export function providerFor(
  cfg: ProviderConfig,
  keyOverride?: string,
  timeoutMs: number = DEFAULT_PROVIDER_TIMEOUT_MS,
): ProviderV4 {
  if (
    cfg.allowPrivateBaseUrl === true &&
    cfg.provider !== "local" &&
    cfg.provider !== "ollama"
  ) {
    throw new ValidationError(
      "allowPrivateBaseUrl is only supported on local and ollama lanes",
      { provider: cfg.provider },
    );
  }
  const allowPrivateSelfHosted =
    cfg.allowPrivateBaseUrl === true &&
    (cfg.provider === "local" || cfg.provider === "ollama");
  const apiKey =
    keyOverride ??
    (cfg.apiKeyEnv !== undefined ? process.env[cfg.apiKeyEnv] : undefined);
  const key = apiKey !== undefined ? { apiKey } : {};
  // SSRF guard once, before the switch. Private/loopback/non-https targets remain blocked by
  // default for every provider; self-hosted `local`/`ollama` lanes may explicitly opt in via
  // `allowPrivateBaseUrl: true`, which still unconditionally blocks cloud metadata and link-local
  // addresses at both construction and DNS-resolve time (and forces `redirect: "error"`).
  if (cfg.baseUrl !== undefined) {
    if (allowPrivateSelfHosted) {
      assertSafeSelfHostedUrl(cfg.baseUrl);
    } else {
      assertSafePublicUrl(cfg.baseUrl);
    }
  }
  const base = cfg.baseUrl !== undefined ? { baseURL: cfg.baseUrl } : {};
  const deadline = { fetch: timeoutFetch(timeoutMs) };
  const transport =
    cfg.baseUrl !== undefined
      ? allowPrivateSelfHosted
        ? { fetch: selfHostedGuardedFetch(timeoutMs) }
        : {
            fetch: ((input: string | URL | Request, init?: RequestInit) =>
              ssrfGuardedFetch(input, init, { timeoutMs })) as typeof fetch,
          }
      : deadline;
  switch (cfg.provider) {
    case "openai":
      return createOpenAI({ ...key, ...base, ...transport });
    case "anthropic":
      return createAnthropic({ ...key, ...base, ...transport });
    case "google":
      return createGoogle({ ...key, ...base, ...transport });
    // The three OpenAI-COMPATIBLE (not OpenAI) backends ride `createOpenAICompatible`: its
    // `languageModel()` IS the chat model, pinning live calls to `/chat/completions` — where
    // `createOpenAI` would default to the Responses API (see the file header). `includeUsage` opts
    // STREAMING responses into usage reporting (`stream_options.include_usage`) so the meter's
    // reconcile leg trues to the provider's actuals instead of the chars/4 estimate.
    case "openrouter":
      return createOpenAICompatible({
        name: "openrouter",
        ...key,
        baseURL: cfg.baseUrl ?? OPENROUTER_BASE_URL,
        includeUsage: true,
        ...transport,
      });
    // Groq / Mistral / Together: real hosted OpenAI-compatible vendors, each with a hardcoded
    // default `baseUrl` (overridable via `cfg.baseUrl`, like `openrouter`'s — e.g. to point at a
    // gateway/proxy). Unlike `local`/`ollama`'s "local" placeholder key, these are paid vendor
    // APIs: a missing key fails closed instead of reaching the vendor with an empty/absent
    // Authorization header.
    case "groq":
    case "mistral":
    case "together": {
      if (apiKey === undefined) {
        throw new ValidationError(
          `provider apiKey required for the ${cfg.provider} lane (name its env var via apiKeyEnv)`,
          { provider: cfg.provider },
        );
      }
      const defaultBaseUrl =
        cfg.provider === "groq"
          ? GROQ_BASE_URL
          : cfg.provider === "mistral"
            ? MISTRAL_BASE_URL
            : TOGETHER_BASE_URL;
      return createOpenAICompatible({
        name: cfg.provider,
        apiKey,
        baseURL: cfg.baseUrl ?? defaultBaseUrl,
        includeUsage: true,
        ...transport,
      });
    }
    // `ollama` serves an OpenAI-compatible endpoint, so it rides the same adapter as `local` — the
    // adopter names the `baseUrl` of their host (no localhost default, per the security floor).
    case "local":
    case "ollama":
      if (cfg.baseUrl === undefined) {
        // Fail closed: `createOpenAI` used to silently fall back to api.openai.com for a
        // baseUrl-less self-hosted lane — a misdirected live call, never the adopter's host. The
        // compatible adapter REQUIRES a baseURL, and the security floor forbids a localhost
        // default.
        throw new ValidationError(
          "provider baseUrl required for a local/ollama lane",
          { provider: cfg.provider },
        );
      }
      return createOpenAICompatible({
        name: cfg.provider,
        apiKey: apiKey ?? "local",
        baseURL: cfg.baseUrl,
        includeUsage: true,
        ...transport,
      });
    // AWS Bedrock: SigV4, a two-part credential + region. `apiKeyEnv` names the access-key-id env
    // var, `apiSecretEnv` the secret-access-key env var; omit both to fall back to the AWS SDK's
    // default credential chain. `region` defaults to `AWS_REGION` when unset.
    case "bedrock": {
      const secret =
        cfg.apiSecretEnv !== undefined
          ? process.env[cfg.apiSecretEnv]
          : undefined;
      return createAmazonBedrock({
        ...(cfg.region !== undefined ? { region: cfg.region } : {}),
        ...(apiKey !== undefined ? { accessKeyId: apiKey } : {}),
        ...(secret !== undefined ? { secretAccessKey: secret } : {}),
        ...base,
        ...deadline,
      });
    }
    // Azure OpenAI: `model` addresses a DEPLOYMENT; `baseUrl` is the resource endpoint and
    // `apiVersion` pins the per-call API version. AI SDK v6 changed `languageModel()` to the
    // Responses API, so override that registry entry with `chat()` to preserve Caisson's
    // established Chat Completions transport while retaining the provider's embedding/image
    // capabilities.
    case "azure-openai": {
      const azure = createAzure({
        ...key,
        ...base,
        ...(cfg.apiVersion !== undefined ? { apiVersion: cfg.apiVersion } : {}),
        ...transport,
      });
      return { ...azure, languageModel: (modelId) => azure.chat(modelId) };
    }
  }
}

/**
 * Build the provider map (`lane:<lane>` → instance) for every non-tenant lane in `settings` — the
 * input to `buildRegistryResolver` / `buildEmbeddingRegistryResolver`. Lanes sharing identical
 * transport settings reuse one built client instance while distinct configs (baseUrl, apiKeyEnv,
 * region, apiVersion, allowPrivateBaseUrl) stay isolated under their own `lane:<lane>` keys, and
 * explicit provider-key overrides (`{ ...defaultProviders(settings), openai: proxy }`) remain
 * unambiguous. `timeoutMs` threads to every built {@link providerFor}.
 */
export function defaultProviders(
  settings: AiSettings,
  timeoutMs: number = DEFAULT_PROVIDER_TIMEOUT_MS,
): Record<string, ProviderV4> {
  const providers: Record<string, ProviderV4> = {};
  const byTransport = new Map<string, ProviderV4>();
  for (const [lane, cfg] of Object.entries(settings.lanes)) {
    // A per-tenant (BYOK) lane has no boot-time key — it is resolved per-request with the tenant's
    // decrypted key, so it is skipped here (there is nothing to build without a tenant).
    if (cfg.keySource === "tenant") continue;
    const transportKey = providerTransportKey(cfg);
    let instance = byTransport.get(transportKey);
    if (instance === undefined) {
      instance = providerFor(cfg, undefined, timeoutMs);
      byTransport.set(transportKey, instance);
    }
    providers[laneProviderKey(lane)] = instance;
  }
  return providers;
}
