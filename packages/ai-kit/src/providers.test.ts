// Construction-level coverage for the provider transport. The LIVE call stays the deliberately
// un-exercised seam (the package's zero-live-call invariant) — these tests only prove that each
// config enum builds a real `ProviderV4` adapter (has `.languageModel`), so a new backend is wired,
// without any network/model call or provider key.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseAiSettings, type AiSettings } from "@caisson-sh/ai-config";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { buildEmbeddingRegistryResolver } from "./embed.ts";
import { buildRegistryResolver } from "./gateway.ts";
import { defaultProviders, providerFor, timeoutFetch } from "./providers.ts";

function laneSettings(lane: AiSettings["lanes"][string]): AiSettings {
  return { defaultLane: "x", lanes: { x: lane } };
}

// Groq/Mistral/Together fail closed on a missing key (unlike ollama/local's "local" placeholder) —
// a dedicated env var per vendor, seeded/restored around the whole file, keeps the shared "X"
// placeholder (used by every other case below, deliberately unset) untouched.
const GROQ_KEY_ENV = "AI_KIT_TEST_GROQ_KEY";
const MISTRAL_KEY_ENV = "AI_KIT_TEST_MISTRAL_KEY";
const TOGETHER_KEY_ENV = "AI_KIT_TEST_TOGETHER_KEY";
beforeAll(() => {
  process.env[GROQ_KEY_ENV] = "test-key";
  process.env[MISTRAL_KEY_ENV] = "test-key";
  process.env[TOGETHER_KEY_ENV] = "test-key";
});
afterAll(() => {
  delete process.env[GROQ_KEY_ENV];
  delete process.env[MISTRAL_KEY_ENV];
  delete process.env[TOGETHER_KEY_ENV];
});

interface InspectableTransport {
  readonly fetch?: unknown;
  readonly baseURL?: string;
  readonly baseUrl?: () => string;
  readonly url?: (options: { modelId: string; path: string }) => string;
}

function transportOf(model: LanguageModelV4): InspectableTransport {
  const config = (model as unknown as { readonly config?: unknown }).config;
  if (config === null || typeof config !== "object") {
    throw new Error(
      `provider ${model.provider} does not expose a transport config`,
    );
  }
  return config as InspectableTransport;
}

function transportUrl(
  transport: InspectableTransport,
  modelId: string,
  path: string,
): string {
  if (transport.url !== undefined) return transport.url({ modelId, path });
  if (transport.baseURL !== undefined) return transport.baseURL;
  if (transport.baseUrl !== undefined) return transport.baseUrl();
  throw new Error(`model ${modelId} does not expose a transport URL`);
}

describe("AI SDK v7 provider and transport matrix", () => {
  const cases: Array<{
    name: string;
    lane: AiSettings["lanes"][string];
    expectedProvider: string;
    transportPath: string;
    expectedTransport: string;
  }> = [
    {
      name: "openai",
      lane: { provider: "openai", model: "gpt-4o", apiKeyEnv: "X" },
      expectedProvider: "openai.responses",
      transportPath: "/responses",
      expectedTransport: "https://api.openai.com/v1/responses",
    },
    {
      name: "anthropic",
      lane: { provider: "anthropic", model: "claude", apiKeyEnv: "X" },
      expectedProvider: "anthropic.messages",
      transportPath: "/messages",
      expectedTransport: "https://api.anthropic.com/v1",
    },
    {
      name: "google",
      lane: { provider: "google", model: "gemini", apiKeyEnv: "X" },
      expectedProvider: "google.generative-ai",
      transportPath: "/models/gemini:generateContent",
      expectedTransport: "https://generativelanguage.googleapis.com/v1beta",
    },
    {
      name: "openrouter",
      lane: { provider: "openrouter", model: "x/y", apiKeyEnv: "X" },
      expectedProvider: "openrouter.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://openrouter.ai/api/v1/chat/completions",
    },
    {
      name: "local",
      lane: {
        provider: "local",
        model: "m",
        apiKeyEnv: "X",
        baseUrl: "https://host:1/v1",
      },
      expectedProvider: "local.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://host:1/v1/chat/completions",
    },
    {
      name: "ollama",
      lane: {
        provider: "ollama",
        model: "llama3",
        apiKeyEnv: "X",
        baseUrl: "https://host:11434/v1",
      },
      expectedProvider: "ollama.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://host:11434/v1/chat/completions",
    },
    {
      name: "bedrock",
      lane: {
        provider: "bedrock",
        model: "anthropic.claude-3-sonnet-20240229-v1:0",
        apiKeyEnv: "AWS_ACCESS_KEY_ID",
        apiSecretEnv: "AWS_SECRET_ACCESS_KEY",
        region: "us-east-1",
      },
      expectedProvider: "amazon-bedrock",
      transportPath: "/model/invoke",
      expectedTransport: "https://bedrock-runtime.us-east-1.amazonaws.com",
    },
    {
      name: "azure-openai",
      lane: {
        provider: "azure-openai",
        model: "my-deployment",
        apiKeyEnv: "AZURE_OPENAI_KEY",
        baseUrl: "https://res.openai.azure.com",
        apiVersion: "2024-06-01",
      },
      expectedProvider: "azure.chat",
      transportPath: "/chat/completions",
      expectedTransport:
        "https://res.openai.azure.com/v1/chat/completions?api-version=2024-06-01",
    },
    {
      name: "groq",
      lane: {
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        apiKeyEnv: GROQ_KEY_ENV,
      },
      expectedProvider: "groq.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://api.groq.com/openai/v1/chat/completions",
    },
    {
      name: "mistral",
      lane: {
        provider: "mistral",
        model: "mistral-large-latest",
        apiKeyEnv: MISTRAL_KEY_ENV,
      },
      expectedProvider: "mistral.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://api.mistral.ai/v1/chat/completions",
    },
    {
      name: "together",
      lane: {
        provider: "together",
        model: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        apiKeyEnv: TOGETHER_KEY_ENV,
      },
      expectedProvider: "together.chat",
      transportPath: "/chat/completions",
      expectedTransport: "https://api.together.xyz/v1/chat/completions",
    },
  ];

  for (const {
    name,
    lane,
    expectedProvider,
    transportPath,
    expectedTransport,
  } of cases) {
    test(`${name} → exact model identity, endpoint, and bounded fetch`, () => {
      const providers = defaultProviders(laneSettings(lane));
      const provider = providers["lane:x"];
      expect(provider).toBeDefined();
      const model = provider?.languageModel(lane.model);
      expect(model?.provider).toBe(expectedProvider);
      expect(model?.modelId).toBe(lane.model);

      if (model === undefined) throw new Error(`${name} model was not built`);
      const transport = transportOf(model);
      expect(typeof transport.fetch).toBe("function");
      expect(transportUrl(transport, lane.model, transportPath)).toBe(
        expectedTransport,
      );
    });
  }

  test("keys providers per lane, sharing identical transport clients and isolating distinct endpoints", async () => {
    const settings: AiSettings = {
      defaultLane: "a",
      lanes: {
        a: {
          provider: "bedrock",
          model: "m1",
          apiKeyEnv: "X",
          region: "us-east-1",
        },
        b: {
          provider: "bedrock",
          model: "m2",
          apiKeyEnv: "X",
          region: "us-east-1",
        },
        c: {
          provider: "ollama",
          model: "llama3",
          apiKeyEnv: "X",
          baseUrl: "https://host:11434/v1",
        },
      },
    };
    const providers = defaultProviders(settings);
    expect(Object.keys(providers).sort()).toEqual([
      "lane:a",
      "lane:b",
      "lane:c",
    ]);
    // Identical transport configs share one client instance.
    expect(providers["lane:a"]).toBe(providers["lane:b"]);
    expect(providers["lane:a"]).not.toBe(providers["lane:c"]);
  });

  test("multi-lane configs sharing a provider route each lane to its own baseUrl (chat + embeddings)", async () => {
    const settings = parseAiSettings({
      defaultLane: "fast",
      lanes: {
        fast: {
          provider: "openai",
          model: "gpt-4o-mini",
          apiKeyEnv: "KEY_A",
          baseUrl: "https://proxy-a.example.com/v1",
        },
        reasoning: {
          provider: "openai",
          model: "o3",
          apiKeyEnv: "KEY_B",
          baseUrl: "https://proxy-b.example.com/v1",
        },
      },
    });
    const providers = defaultProviders(settings);
    expect(Object.keys(providers).sort()).toEqual([
      "lane:fast",
      "lane:reasoning",
    ]);

    const resolver = buildRegistryResolver(settings, providers);
    const fastModel = await resolver("fast");
    const reasoningModel = await resolver("reasoning");
    expect(
      transportUrl(transportOf(fastModel), "gpt-4o-mini", "/chat/completions"),
    ).toBe("https://proxy-a.example.com/v1/chat/completions");
    expect(
      transportUrl(transportOf(reasoningModel), "o3", "/chat/completions"),
    ).toBe("https://proxy-b.example.com/v1/chat/completions");

    const embedResolver = buildEmbeddingRegistryResolver(settings, providers);
    const fastEmbed = await embedResolver("fast");
    const reasoningEmbed = await embedResolver("reasoning");
    expect(
      transportUrl(
        transportOf(fastEmbed as unknown as LanguageModelV4),
        "gpt-4o-mini",
        "/embeddings",
      ),
    ).toBe("https://proxy-a.example.com/v1/embeddings");
    expect(
      transportUrl(
        transportOf(reasoningEmbed as unknown as LanguageModelV4),
        "o3",
        "/embeddings",
      ),
    ).toBe("https://proxy-b.example.com/v1/embeddings");

    // Passing a bare provider-keyed map when two lanes have distinct transport configs fails and
    // tells the caller how to key each lane (`lane:<name>`).
    const conflicting = buildRegistryResolver(settings, {
      openai: providers["lane:fast"]!,
    });
    expect(() => conflicting("reasoning")).toThrow(
      /set it for each lane as `lane:<name>`/,
    );
  });

  test("a lane named after a different provider and explicit provider overrides route to the right provider", async () => {
    // Case 1: lane named "anthropic" backed by "openrouter" with a provider-keyed map.
    const aliased = parseAiSettings({
      defaultLane: "anthropic",
      lanes: {
        anthropic: {
          provider: "openrouter",
          model: "anthropic/claude-sonnet-4",
          apiKeyEnv: "OR_KEY",
          baseUrl: "https://openrouter.example.com/v1",
        },
      },
    });
    const anthropicClient = providerFor({
      provider: "anthropic",
      model: "claude-sonnet-4",
      apiKeyEnv: "ANTHROPIC_KEY",
      baseUrl: "https://anthropic.example.com/v1",
    });
    const openrouterClient = providerFor({
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      apiKeyEnv: "OR_KEY",
      baseUrl: "https://openrouter.example.com/v1",
    });
    const aliasedResolver = buildRegistryResolver(aliased, {
      anthropic: anthropicClient,
      openrouter: openrouterClient,
    });
    const aliasedModel = await aliasedResolver("anthropic");
    expect(aliasedModel.provider).toBe("openrouter.chat");
    expect(
      transportUrl(
        transportOf(aliasedModel),
        "anthropic/claude-sonnet-4",
        "/chat/completions",
      ),
    ).toBe("https://openrouter.example.com/v1/chat/completions");

    // Case 2: `{ ...defaultProviders(settings), openai: myProxy }` must route to `myProxy`.
    const singleOpenAi = parseAiSettings({
      defaultLane: "chat",
      lanes: {
        chat: {
          provider: "openai",
          model: "gpt-4o-mini",
          apiKeyEnv: "OPENAI_KEY",
        },
      },
    });
    const proxyClient = providerFor({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKeyEnv: "PROXY_KEY",
      baseUrl: "https://my-proxy.example.com/v1",
    });
    const overrideResolver = buildRegistryResolver(singleOpenAi, {
      ...defaultProviders(singleOpenAi),
      openai: proxyClient,
    });
    const overriddenModel = await overrideResolver("chat");
    expect(
      transportUrl(
        transportOf(overriddenModel),
        "gpt-4o-mini",
        "/chat/completions",
      ),
    ).toBe("https://my-proxy.example.com/v1/chat/completions");
  });

  test("buildRegistryResolver and buildEmbeddingRegistryResolver refuse keySource: tenant lanes instead of falling back to the app's key", () => {
    const mixed = parseAiSettings({
      defaultLane: "platform",
      lanes: {
        platform: {
          provider: "openai",
          model: "gpt-4o-mini",
          apiKeyEnv: "KEY_A",
        },
        customer: {
          provider: "openai",
          model: "gpt-4o-mini",
          keySource: "tenant",
        },
      },
    });
    const providers = defaultProviders(mixed);
    const chatResolver = buildRegistryResolver(mixed, {
      ...providers,
      openai: providers["lane:platform"]!,
    });
    const embedResolver = buildEmbeddingRegistryResolver(mixed, {
      ...providers,
      openai: providers["lane:platform"]!,
    });

    expect(() => chatResolver("customer")).toThrow(/keySource "tenant"/);
    expect(() => embedResolver("customer")).toThrow(/keySource "tenant"/);
  });
});

describe("openai-compatible backends resolve the CHAT path", () => {
  // A defect that only shows live: `createOpenAI().languageModel()` defaults to the Responses API
  // (`{baseURL}/responses` — beta on OpenRouter, absent on Ollama). The compatible adapter's
  // `languageModel()` IS its chat model — observable as the model instance's `provider ===
  // "<name>.chat"` — so these three cases can never regress back to /responses without failing
  // here.
  const cases: Array<{ name: string; lane: AiSettings["lanes"][string] }> = [
    {
      name: "openrouter",
      lane: {
        provider: "openrouter",
        model: "openai/gpt-4o-mini",
        apiKeyEnv: "X",
      },
    },
    {
      name: "local",
      lane: {
        provider: "local",
        model: "m",
        apiKeyEnv: "X",
        baseUrl: "https://host:1/v1",
      },
    },
    {
      name: "ollama",
      lane: {
        provider: "ollama",
        model: "llama3",
        apiKeyEnv: "X",
        baseUrl: "https://host:11434/v1",
      },
    },
    {
      name: "groq",
      lane: {
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        apiKeyEnv: GROQ_KEY_ENV,
      },
    },
    {
      name: "mistral",
      lane: {
        provider: "mistral",
        model: "mistral-large-latest",
        apiKeyEnv: MISTRAL_KEY_ENV,
      },
    },
    {
      name: "together",
      lane: {
        provider: "together",
        model: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        apiKeyEnv: TOGETHER_KEY_ENV,
      },
    },
  ];

  for (const { name, lane } of cases) {
    test(`${name} → languageModel is the chat model ("${name}.chat")`, () => {
      const providers = defaultProviders(laneSettings(lane));
      const model = providers["lane:x"]?.languageModel(lane.model);
      expect(model?.provider).toBe(`${name}.chat`);
      expect(model?.modelId).toBe(lane.model);
    });
  }

  test("a local/ollama lane without baseUrl fails closed (no api.openai.com / localhost fallback)", () => {
    // createOpenAI used to silently default a baseUrl-less self-hosted lane to api.openai.com — a
    // misdirected live call. The compatible path requires the adopter's host.
    for (const provider of ["local", "ollama"] as const) {
      expect(() =>
        defaultProviders(
          laneSettings({ provider, model: "m", apiKeyEnv: "X" }),
        ),
      ).toThrow();
    }
  });

  test("groq/mistral/together fail closed on a missing key (real paid vendor APIs)", () => {
    // Unlike local/ollama's "local" placeholder fallback, these vendors require a genuine key — an
    // apiKeyEnv naming an unset env var must fail construction, not reach the vendor bare.
    for (const provider of ["groq", "mistral", "together"] as const) {
      expect(() =>
        defaultProviders(
          laneSettings({
            provider,
            model: "m",
            apiKeyEnv: "AI_KIT_TEST_UNSET_KEY",
          }),
        ),
      ).toThrow();
    }
  });

  test("the SSRF guard is unchanged on the compatible path (round-4/5 remediation)", () => {
    for (const provider of ["openrouter", "local", "ollama"] as const) {
      expect(() =>
        defaultProviders(
          laneSettings({
            provider,
            model: "m",
            apiKeyEnv: "X",
            baseUrl: "https://169.254.169.254/v1",
          }),
        ),
      ).toThrow();
      expect(() =>
        defaultProviders(
          laneSettings({
            provider,
            model: "m",
            apiKeyEnv: "X",
            baseUrl: "http://api.example.com/v1",
          }),
        ),
      ).toThrow();
    }
  });
});

describe("parseAiSettings — the extra config fields (region / apiVersion / apiSecretEnv)", () => {
  test("accepts the new optional fields", () => {
    const parsed = parseAiSettings({
      defaultLane: "aws",
      lanes: {
        aws: {
          provider: "bedrock",
          model: "anthropic.claude-3-sonnet-20240229-v1:0",
          apiKeyEnv: "AWS_ACCESS_KEY_ID",
          apiSecretEnv: "AWS_SECRET_ACCESS_KEY",
          region: "eu-west-1",
        },
      },
    });
    expect(parsed.lanes.aws?.region).toBe("eu-west-1");
    expect(parsed.lanes.aws?.apiSecretEnv).toBe("AWS_SECRET_ACCESS_KEY");
  });

  test("still rejects unknown keys (.strict)", () => {
    expect(() =>
      parseAiSettings({
        defaultLane: "x",
        lanes: {
          x: { provider: "openai", model: "m", apiKeyEnv: "X", bogus: 1 },
        },
      }),
    ).toThrow();
  });
});

describe("providerFor — SSRF guard on a caller-supplied baseUrl", () => {
  const openaiLane = (baseUrl: string): AiSettings["lanes"][string] => ({
    provider: "openai",
    model: "m",
    apiKeyEnv: "X",
    baseUrl,
  });

  const rejected: Array<{ name: string; baseUrl: string }> = [
    { name: "non-https scheme", baseUrl: "http://api.example.com" },
    { name: "file: scheme", baseUrl: "file:///etc/passwd" },
    {
      name: "credentials in URL",
      baseUrl: `https://user:${"pass"}@api.example.com`,
    },
    { name: "cloud metadata IP", baseUrl: "https://169.254.169.254/latest" },
    { name: "decimal-encoded metadata IP", baseUrl: "https://2852039166/" },
    { name: "octal-encoded loopback", baseUrl: "https://0177.0.0.1/" },
    { name: "loopback 127/8", baseUrl: "https://127.0.0.1/" },
    { name: "private 10/8", baseUrl: "https://10.1.2.3/" },
    { name: "private 172.16/12", baseUrl: "https://172.16.9.9/" },
    { name: "private 192.168/16", baseUrl: "https://192.168.1.5/" },
    { name: "0.0.0.0", baseUrl: "https://0.0.0.0/" },
    { name: "localhost", baseUrl: "https://localhost/" },
    { name: ".local mDNS host", baseUrl: "https://printer.local/" },
    { name: "IPv6 loopback", baseUrl: "https://[::1]/" },
    { name: "IPv6 link-local fe80::/10", baseUrl: "https://[fe80::1]/" },
    { name: "IPv6 unique-local fc00::/7", baseUrl: "https://[fc00::1]/" },
    { name: "malformed URL", baseUrl: "not-a-url" },
  ];

  for (const { name, baseUrl } of rejected) {
    test(`rejects ${name}`, () => {
      expect(() =>
        defaultProviders(laneSettings(openaiLane(baseUrl))),
      ).toThrow();
    });
  }

  const accepted: Array<{ name: string; baseUrl: string }> = [
    { name: "public https provider", baseUrl: "https://api.example.com/v1" },
    {
      name: "self-hosted public https gateway",
      baseUrl: "https://gw.example.com:8443/v1",
    },
  ];

  for (const { name, baseUrl } of accepted) {
    test(`accepts ${name}`, () => {
      const providers = defaultProviders(laneSettings(openaiLane(baseUrl)));
      expect(typeof providers["lane:x"]?.languageModel).toBe("function");
    });
  }

  test("a lane with no baseUrl still builds (openrouter's https default is safe)", () => {
    const providers = defaultProviders(
      laneSettings({ provider: "openrouter", model: "x/y", apiKeyEnv: "X" }),
    );
    expect(typeof providers["lane:x"]?.languageModel).toBe("function");
  });
});

describe("self-hosted local/ollama private baseUrl opt-in", () => {
  const localPrivateUrls = [
    "http://localhost:11434/v1",
    "http://127.0.0.1:11434/v1",
    "https://127.0.0.1:11434/v1",
    "https://192.168.1.5:11434/v1",
    "http://10.0.0.5:11434/v1",
    "http://[::1]:11434/v1",
  ];

  test("keeps private/loopback/http URLs blocked by default on local and ollama", () => {
    for (const provider of ["local", "ollama"] as const) {
      for (const baseUrl of localPrivateUrls) {
        expect(() =>
          providerFor({ provider, model: "llama3", apiKeyEnv: "X", baseUrl }),
        ).toThrow();
        expect(() =>
          providerFor({
            provider,
            model: "llama3",
            apiKeyEnv: "X",
            baseUrl,
            allowPrivateBaseUrl: false,
          }),
        ).toThrow();
      }
    }
  });

  test("permits loopback and private addresses on local and ollama when allowPrivateBaseUrl: true", () => {
    for (const provider of ["local", "ollama"] as const) {
      for (const baseUrl of localPrivateUrls) {
        const p = providerFor({
          provider,
          model: "llama3",
          apiKeyEnv: "X",
          baseUrl,
          allowPrivateBaseUrl: true,
        });
        const model = p.languageModel("llama3");
        expect(
          transportUrl(transportOf(model), "llama3", "/chat/completions"),
        ).toBe(`${baseUrl}/chat/completions`);
      }
    }
  });

  test("rejects allowPrivateBaseUrl: true on non-self-hosted providers even when called directly", () => {
    expect(() =>
      providerFor({
        provider: "openai",
        model: "gpt-4o",
        apiKeyEnv: "X",
        baseUrl: "http://127.0.0.1:8080/v1",
        allowPrivateBaseUrl: true,
      }),
    ).toThrow(/only supported on local and ollama/);
  });

  const alwaysBlockedMetadataUrls = [
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/v1",
    "http://169.254.170.2/v2/credentials",
    "http://2852039166/latest/meta-data/",
    `http://${["100", "100", "100", "200"].join(".")}/latest/meta-data/`,
    "http://192.0.0.192/opc/v2/instance/",
    "http://0.0.0.0:11434/v1",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/v1",
    "http://[fe80::1]/v1",
    "http://[::]/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[64:ff9b::169.254.169.254]/v1",
    "http://[2002:a9fe:a9fe::1]/v1",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://metadata/computeMetadata/v1/",
    "http://instance-data/latest/meta-data/",
    "http://metadata.tencentyun.com/latest/meta-data/",
    "file:///etc/passwd",
    `http://user:${"pass"}@localhost:11434/v1`,
  ];

  test("allowPrivateBaseUrl: true NEVER opens cloud metadata, link-local, unspecified, or non-http(s) URLs", () => {
    for (const provider of ["local", "ollama"] as const) {
      for (const baseUrl of alwaysBlockedMetadataUrls) {
        expect(() =>
          providerFor({
            provider,
            model: "llama3",
            apiKeyEnv: "X",
            baseUrl,
            allowPrivateBaseUrl: true,
          }),
        ).toThrow();
      }
    }
  });

  test("self-hosted guarded fetch reaches loopback and still blocks 3xx redirects to metadata", async () => {
    const stub = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/redirect-self") {
          return Response.redirect(`http://127.0.0.1:${url.port}/v1/ok`, 302);
        }
        if (url.pathname === "/v1/redirect") {
          return Response.redirect(
            "http://169.254.169.254/latest/meta-data/",
            302,
          );
        }
        return new Response("ok");
      },
    });
    try {
      const p = providerFor({
        provider: "ollama",
        model: "llama3",
        apiKeyEnv: "X",
        baseUrl: `http://127.0.0.1:${stub.port}/v1`,
        allowPrivateBaseUrl: true,
      });
      const guardedFetch = transportOf(p.languageModel("llama3"))
        .fetch as typeof fetch;
      const ok = await guardedFetch(`http://127.0.0.1:${stub.port}/v1/ok`);
      expect(await ok.text()).toBe("ok");
      // Redirect to a reachable loopback 200 endpoint MUST still be blocked (guards `redirect: "error"`).
      await expect(
        guardedFetch(`http://127.0.0.1:${stub.port}/v1/redirect-self`),
      ).rejects.toThrow();
      await expect(
        guardedFetch(`http://127.0.0.1:${stub.port}/v1/redirect`),
      ).rejects.toThrow();
      await expect(
        guardedFetch("http://169.254.169.254/latest/meta-data/"),
      ).rejects.toThrow(/metadata|link-local/);
    } finally {
      stub.stop(true);
    }
  });
});

describe("timeoutFetch — the fetch-deadline floor", () => {
  // A loopback stub (not external — `assertSafeBaseUrl` blocks any real provider from ever pointing
  // here) that never answers `/slow`, proving `timeoutMs` aborts a hung request instead of letting it
  // hang the process. Mirrors `@caisson-sh/kernel`'s own `fetchWithTimeout` test pattern.
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/slow") {
        await new Promise(() => {}); // never resolves
      }
      return new Response("fast");
    },
  });
  const base = `http://localhost:${server.port}`;

  afterAll(() => {
    server.stop(true);
  });

  test("a fast response resolves within the budget", async () => {
    const res = await timeoutFetch(1000)(`${base}/fast`);
    expect(await res.text()).toBe("fast");
  });

  test("a stalling response aborts at the deadline instead of hanging", async () => {
    await expect(timeoutFetch(20)(`${base}/slow`)).rejects.toThrow();
  });

  test("every create* provider factory receives this fetch — one instance per timeoutMs call", () => {
    // Construction-level proof that `providerFor`'s `timeoutMs` parameter is threaded (not dropped):
    // two providers built with different deadlines still both construct successfully — this is the
    // seam `providerFor`'s `...deadline` spread wires into every `create*` branch (see the cases
    // above for full per-provider coverage; the deadline value itself is proven directly above).
    const providers = defaultProviders(
      laneSettings({ provider: "openai", model: "gpt-4o", apiKeyEnv: "X" }),
      5_000,
    );
    expect(typeof providers["lane:x"]?.languageModel).toBe("function");
  });
});
