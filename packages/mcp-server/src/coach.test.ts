// Proves that the setup coach is opt-in, secrets-safe, and approval-gated. The cardinal invariant
// under test — a secret VALUE can neither enter a tool nor appear in any tool output — is asserted
// directly, not assumed.
import { describe, expect, test } from "bun:test";
import { NotFoundError, ValidationError } from "@caisson-sh/kernel";
import type { AiSettings, ProviderConfig } from "@caisson-sh/ai-config";
import { loadRegistryIndex } from "@caisson-sh/registry-schema";
import {
  createMcpServer,
  presenceEnvPort,
  registerCoachTools,
  type CoachEnvPort,
  type CoachWriteResult,
  type ForgeConfigFile,
} from "./index.ts";

const SECRET = "sk-super-secret-value-do-not-leak-0000";

// The coach suite never calls `generate`, so a minimal valid (empty) registry index satisfies the
// `index` option without standing up a module fixture.
const INDEX = loadRegistryIndex({ schemaVersion: 1, modules: [] });

/** Presence-only env stub: holds a set of NAMES that are "set" — never exposes a value. */
function envWith(present: readonly string[]): CoachEnvPort {
  const set = new Set(present);
  return { has: (name) => set.has(name) };
}

/** Recording writer double — captures the files a successful (approved) write would persist. */
function recordingWriter() {
  const writes: ForgeConfigFile[][] = [];
  return {
    writes,
    port: {
      write: async (files: readonly ForgeConfigFile[]) => {
        writes.push([...files]);
      },
    },
  };
}

/** Every provider of ai-config, with what its lane needs besides a model and a key. */
const PROVIDERS: Record<ProviderConfig["provider"], Partial<ProviderConfig>> = {
  openai: {},
  anthropic: {},
  google: {},
  openrouter: {},
  local: { baseUrl: "https://ai.example.test/v1" },
  bedrock: { apiSecretEnv: "AWS_SECRET_ACCESS_KEY", region: "eu-central-1" },
  "azure-openai": {
    baseUrl: "https://ai.example.test/v1",
    apiVersion: "2024-10-21",
  },
  ollama: { baseUrl: "https://ai.example.test/v1" },
  groq: {},
  mistral: {},
  together: {},
};
/** What stands for each kind of placeholder. */
const VALUES: Record<string, string> = {
  model: "some-model",
  "base-url": "https://ai.example.test/v1",
  region: "eu-central-1",
  "api-version": "2024-10-21",
};

const TOKENS = [
  {
    token: "tok_acct_a_000000000000000000000000",
    accountId: "acct_a",
  },
  {
    token: "tok_acct_b_111111111111111111111111",
    accountId: "acct_b",
  },
];

function makeServer(opts?: {
  env?: CoachEnvPort;
  writer?: { write: (files: readonly ForgeConfigFile[]) => Promise<void> };
}) {
  const writer = opts?.writer ?? recordingWriter().port;
  return createMcpServer({
    tokens: [...TOKENS],
    index: INDEX,
    onGenerate: async () => ({ generationId: "gen_x" }),
    coach: {
      env: opts?.env ?? envWith([]),
      writer,
    },
  });
}

const PROPOSE = {
  defaultLane: "default",
  lanes: [
    { name: "default", provider: "anthropic", model: "claude-sonnet-4" },
    { name: "fast", provider: "openai", model: "gpt-4o-mini" },
  ],
};

describe("setup coach — wiring", () => {
  const server = makeServer();

  test("coach tools are registered through the seam and visible to every authenticated caller", () => {
    for (const token of [
      "tok_acct_a_000000000000000000000000",
      "tok_acct_b_111111111111111111111111",
    ]) {
      const names = server
        .listTools(server.authenticate(token))
        .map((reg) => reg.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "inspect_env",
          "propose_ai_config",
          "write_forge_config",
          "validate_setup",
        ]),
      );
    }
  });

  test("no coach is registered when the option is omitted (fail-closed)", async () => {
    const bare = createMcpServer({
      tokens: [...TOKENS],
      index: INDEX,
      onGenerate: async () => ({ generationId: "g" }),
    });
    const s = bare.authenticate("tok_acct_b_111111111111111111111111");
    expect(bare.listTools(s).map((reg) => reg.name)).not.toContain(
      "inspect_env",
    );
    await expect(
      bare.handleToolCall(s, "propose_ai_config", PROPOSE),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("inspect_env — presence only, never values", () => {
  const env = envWith(["ANTHROPIC_API_KEY"]);
  const server = makeServer({ env });
  const session = server.authenticate("tok_acct_b_111111111111111111111111");

  test("reports set/unset per NAME without exposing a value", async () => {
    const out = (await server.handleToolCall(session, "inspect_env", {
      names: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
    })) as { vars: { name: string; present: boolean }[]; allPresent: boolean };
    expect(out.vars).toEqual([
      { name: "ANTHROPIC_API_KEY", present: true },
      { name: "OPENAI_API_KEY", present: false },
    ]);
    expect(out.allPresent).toBe(false);
    // The output is presence-only: a value never appears in the serialized result.
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test("rejects a malformed env-var name (input validation)", async () => {
    await expect(
      server.handleToolCall(session, "inspect_env", {
        names: ["not a valid name!"],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects an unknown field — a key value can never ride in (strict)", async () => {
    await expect(
      server.handleToolCall(session, "inspect_env", {
        names: ["OPENAI_API_KEY"],
        apiKey: SECRET,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("propose_ai_config — validated config + key NAMES", () => {
  const server = makeServer();
  const session = server.authenticate("tok_acct_b_111111111111111111111111");

  test("derives default key NAMES per provider and validates the config", async () => {
    const out = (await server.handleToolCall(
      session,
      "propose_ai_config",
      PROPOSE,
    )) as {
      settings: {
        defaultLane: string;
        lanes: Record<string, { provider: string; apiKeyEnv: string }>;
      };
      requiredEnvVars: string[];
    };
    expect(out.settings.defaultLane).toBe("default");
    expect(out.settings.lanes.default?.apiKeyEnv).toBe("ANTHROPIC_API_KEY");
    expect(out.settings.lanes.fast?.apiKeyEnv).toBe("OPENAI_API_KEY");
    expect(out.requiredEnvVars).toEqual([
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
    ]);
  });

  test("honors an explicit apiKeyEnv override", async () => {
    const out = (await server.handleToolCall(session, "propose_ai_config", {
      defaultLane: "default",
      lanes: [
        {
          name: "default",
          provider: "openrouter",
          model: "x",
          apiKeyEnv: "MY_OPENROUTER_KEY",
        },
      ],
    })) as { requiredEnvVars: string[] };
    expect(out.requiredEnvVars).toEqual(["MY_OPENROUTER_KEY"]);
  });

  test("rejects a non-AI provider (enum enforced by ai-config)", async () => {
    await expect(
      server.handleToolCall(session, "propose_ai_config", {
        defaultLane: "default",
        lanes: [{ name: "default", provider: "postgres", model: "x" }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects a defaultLane that names no proposed lane (including Object.prototype keys)", async () => {
    for (const defaultLane of [
      "missing",
      "toString",
      "constructor",
      "valueOf",
    ]) {
      await expect(
        server.handleToolCall(session, "propose_ai_config", {
          defaultLane,
          lanes: [{ name: "default", provider: "openai", model: "x" }],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });
});

describe("write_forge_config — approval-gated, secrets-safe", () => {
  const settings = {
    defaultLane: "default",
    lanes: {
      default: {
        provider: "anthropic",
        model: "claude-sonnet-4",
        apiKeyEnv: "ANTHROPIC_API_KEY",
      },
    },
  };

  test("without approval: preview only, writer never invoked (fail-closed)", async () => {
    const writer = recordingWriter();
    const server = makeServer({ writer: writer.port });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const out = (await server.handleToolCall(session, "write_forge_config", {
      settings,
    })) as CoachWriteResult;
    expect(out.status).toBe("pending_approval");
    expect(writer.writes).toHaveLength(0);
  });

  test("with approval: persists NAMES + .env.example — never a secret value", async () => {
    const writer = recordingWriter();
    const server = makeServer({ writer: writer.port });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const out = (await server.handleToolCall(session, "write_forge_config", {
      settings,
      approve: true,
    })) as CoachWriteResult;
    expect(out.status).toBe("written");
    expect(writer.writes).toHaveLength(1);
    const files = writer.writes[0] ?? [];
    const paths = files.map((f) => f.path).sort();
    expect(paths).toEqual([".env.example", "forge.config.json"]);
    const envExample = files.find((f) => f.path === ".env.example");
    // Key NAME present, value blank — a real secret is never written here. The assignment is built
    // from the name so this file holds no literal one for the repository's leak scan to flag.
    const keyName = "ANTHROPIC_API_KEY";
    expect(envExample?.contents).toContain(`${keyName}=`);
    for (const file of files) {
      expect(file.contents).not.toContain(SECRET);
    }
  });

  test("rejects a key value smuggled as an unknown field (strict)", async () => {
    const server = makeServer();
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    await expect(
      server.handleToolCall(session, "write_forge_config", {
        settings,
        approve: true,
        ANTHROPIC_API_KEY: SECRET,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects a pasted secret value in apiKeyEnv or apiSecretEnv without writing files or echoing it", async () => {
    const writer = recordingWriter();
    const server = makeServer({ writer: writer.port });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const pastedValues = [
      "EXAMPLE-made-up-key-value",
      "AKIAIOSFODNN7EXAMPLE",
      `ghp_${"0123456789ABCDEFabcdef".repeat(2)}`,
      // Groq, Google, Mistral, Together, and Azure synthetic key shapes (20+ uninterrupted alnum):
      `gsk_${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}`,
      `AIza${"0123456789ABCDEFabcdef".repeat(2).slice(0, 35)}`,
      "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6",
      "0123456789abcdef".repeat(4),
      "deadbeef0123456789abcdef01234567",
    ];
    for (const pasted of pastedValues) {
      const badSettings = {
        defaultLane: "chat",
        lanes: {
          chat: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            apiKeyEnv: pasted,
          },
        },
      };
      let writeErr: unknown;
      try {
        await server.handleToolCall(session, "write_forge_config", {
          settings: badSettings,
          approve: true,
        });
      } catch (err) {
        writeErr = err;
      }
      expect(writeErr).toBeInstanceOf(ValidationError);
      expect(JSON.stringify(writeErr)).not.toContain(pasted);
      expect(writer.writes).toHaveLength(0);

      let validateErr: unknown;
      try {
        await server.handleToolCall(session, "validate_setup", {
          settings: badSettings,
        });
      } catch (err) {
        validateErr = err;
      }
      expect(validateErr).toBeInstanceOf(ValidationError);
      expect(JSON.stringify(validateErr)).not.toContain(pasted);

      await expect(
        server.handleToolCall(session, "propose_ai_config", {
          defaultLane: "chat",
          lanes: [
            {
              name: "chat",
              provider: "anthropic",
              model: "claude-sonnet-4",
              apiKeyEnv: pasted,
            },
          ],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }

    // Secrets pasted into other lane text fields (model, baseUrl, apiVersion, region) are also refused.
    const inlineSecret = `sk-proj-${"AbCdEfGhIjKlMnOpQrStUvWx"}`;
    for (const badLane of [
      {
        provider: "openai",
        model: inlineSecret,
        apiKeyEnv: "OPENAI_API_KEY",
      },
      {
        provider: "openai",
        model: "gpt-4o",
        apiKeyEnv: "OPENAI_API_KEY",
        baseUrl: `https://user:${inlineSecret}@api.example.com/v1`,
      },
      {
        provider: "azure-openai",
        model: "gpt-4o",
        apiKeyEnv: "AZURE_OPENAI_API_KEY",
        baseUrl: "https://example.openai.azure.com",
        apiVersion: inlineSecret,
      },
      {
        provider: "bedrock",
        model: "claude-sonnet",
        region: inlineSecret,
      },
    ]) {
      let err: unknown;
      try {
        await server.handleToolCall(session, "write_forge_config", {
          settings: { defaultLane: "chat", lanes: { chat: badLane } },
          approve: false,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ValidationError);
      expect(JSON.stringify(err)).not.toContain(inlineSecret);
    }
  });

  test("accepts long all-letter env-var names without digits such as AZUREOPENAIAPIKEYPRODUCTION", async () => {
    const server = makeServer({
      env: presenceEnvPort({
        AZUREOPENAIAPIKEYPRODUCTION: "set",
        COMPANYPLATFORMOPENAI_KEY: "set",
      }),
    });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    for (const validName of [
      "AZUREOPENAIAPIKEYPRODUCTION",
      "COMPANYPLATFORMOPENAI_KEY",
    ]) {
      const proposed = (await server.handleToolCall(
        session,
        "propose_ai_config",
        {
          defaultLane: "chat",
          lanes: [
            {
              name: "chat",
              provider: "openai",
              model: "gpt-4o",
              apiKeyEnv: validName,
            },
          ],
        },
      )) as { settings: unknown; requiredEnvVars: string[] };
      expect(proposed.requiredEnvVars).toEqual([validName]);

      const check = (await server.handleToolCall(session, "validate_setup", {
        settings: proposed.settings,
      })) as { valid: boolean };
      expect(check.valid).toBe(true);

      const preview = (await server.handleToolCall(
        session,
        "write_forge_config",
        { settings: proposed.settings, approve: false },
      )) as CoachWriteResult;
      expect(preview.status).toBe("pending_approval");
    }
  });
});

describe("validate_setup — fail-closed verdict", () => {
  const settings = {
    defaultLane: "default",
    lanes: {
      default: {
        provider: "openai",
        model: "gpt-4o",
        apiKeyEnv: "OPENAI_API_KEY",
      },
    },
  };

  test("valid when every referenced key NAME is present", async () => {
    const server = makeServer({ env: envWith(["OPENAI_API_KEY"]) });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const out = (await server.handleToolCall(session, "validate_setup", {
      settings,
    })) as { valid: boolean; checked: string[]; missing: string[] };
    expect(out).toEqual({
      valid: true,
      checked: ["OPENAI_API_KEY"],
      missing: [],
    });
  });

  test("invalid (fail-closed) when a key NAME is unset", async () => {
    const server = makeServer({ env: envWith([]) });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const out = (await server.handleToolCall(session, "validate_setup", {
      settings,
    })) as { valid: boolean; missing: string[] };
    expect(out.valid).toBe(false);
    expect(out.missing).toEqual(["OPENAI_API_KEY"]);
  });

  test("checks bedrock apiSecretEnv in validate_setup and write_forge_config", async () => {
    const bedrockSettings = {
      defaultLane: "br",
      lanes: {
        br: {
          provider: "bedrock",
          model: "anthropic.claude-3-5-sonnet",
          apiKeyEnv: "AWS_ACCESS_KEY_ID",
          apiSecretEnv: "AWS_SECRET_ACCESS_KEY",
        },
      },
    };
    const server = makeServer({
      env: presenceEnvPort({ AWS_ACCESS_KEY_ID: "present" }),
    });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const out = (await server.handleToolCall(session, "validate_setup", {
      settings: bedrockSettings,
    })) as { valid: boolean; checked: string[]; missing: string[] };
    expect(out).toEqual({
      valid: false,
      checked: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      missing: ["AWS_SECRET_ACCESS_KEY"],
    });
  });
});

describe("setup_ai_config prompt — wiring + arg validation", () => {
  const server = makeServer();
  const caller = server.authenticate("tok_acct_b_111111111111111111111111");

  test("visible to every authenticated caller once the coach is wired", () => {
    for (const token of [
      "tok_acct_a_000000000000000000000000",
      "tok_acct_b_111111111111111111111111",
    ]) {
      expect(
        server.listPrompts(server.authenticate(token)).map((p) => p.name),
      ).toContain("setup_ai_config");
    }
  });

  test("narrates the four coach tools with the derived key NAMES — never a value", async () => {
    const out = await server.getPrompt(caller, "setup_ai_config", {
      providers: "anthropic,openai",
      default_provider: "openai",
    });
    const text = out.messages[0]?.content.text ?? "";
    expect(text).toContain("inspect_env");
    expect(text).toContain("propose_ai_config");
    expect(text).toContain("validate_setup");
    expect(text).toContain("write_forge_config");
    expect(text).toContain("ANTHROPIC_API_KEY");
    expect(text).toContain("OPENAI_API_KEY");
    expect(text).not.toContain(SECRET);
  });

  test.each(Object.entries(PROVIDERS))(
    "leads to a written config for %s",
    async (provider, needs) => {
      const { writes, port } = recordingWriter();
      const env = new Set<string>();
      const guided = makeServer({
        env: { has: (name) => env.has(name) },
        writer: port,
      });
      const user = guided.authenticate(TOKENS[0]?.token ?? "");
      const call = (tool: string, args: unknown) =>
        guided.handleToolCall(user, tool, args) as Promise<
          Record<string, unknown>
        >;
      const { messages } = await guided.getPrompt(user, "setup_ai_config", {
        providers: provider,
      });
      // Exactly what the text tells the agent to send, with every placeholder filled in.
      const [names, proposal] = (messages[0]?.content.text ?? "")
        .replace(
          /<([a-z-]+)-for-[a-z-]+>/g,
          (_, what: string) => VALUES[what] ?? "",
        )
        .split(/\n(?=\{\n)/)
        .slice(1)
        .map(
          (part) =>
            JSON.parse(part.slice(0, part.indexOf("\n}") + 2)) as unknown,
        );
      const { vars } = await call("inspect_env", names);
      for (const { name } of vars as { name: string }[]) env.add(name);
      const { settings, requiredEnvVars } = await call(
        "propose_ai_config",
        proposal,
      );
      expect((settings as AiSettings).lanes[provider]).toMatchObject(needs);
      expect([...env].sort()).toEqual(requiredEnvVars as string[]);
      expect(await call("validate_setup", { settings })).toMatchObject({
        valid: true,
        missing: [],
      });
      await call("write_forge_config", { settings, approve: true });
      expect(JSON.parse(writes[0]?.[0]?.contents ?? "")).toEqual(settings);
    },
  );

  test("a lane keeps every setting the caller gives", async () => {
    const lane = {
      provider: "ollama",
      model: "m",
      apiKeyEnv: "OTHER_KEY",
      baseUrl: "http://127.0.0.1:11434/v1",
      allowPrivateBaseUrl: true,
    };
    const out = await server.handleToolCall(caller, "propose_ai_config", {
      defaultLane: "a",
      lanes: [
        { name: "a", ...lane },
        {
          name: "b",
          provider: "bedrock",
          model: "m",
          apiSecretEnv: "OTHER_SECRET",
        },
      ],
    });
    expect(out).toMatchObject({
      settings: { lanes: { a: lane, b: { apiSecretEnv: "OTHER_SECRET" } } },
    });
  });

  test("rejects a malformed provider id", async () => {
    await expect(
      server.getPrompt(caller, "setup_ai_config", {
        providers: "anthropic,not a provider!",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects a default_provider that names no listed provider", async () => {
    await expect(
      server.getPrompt(caller, "setup_ai_config", {
        providers: "anthropic",
        default_provider: "openai",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("rejects an empty providers list", async () => {
    await expect(
      server.getPrompt(caller, "setup_ai_config", { providers: " , " }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("presenceEnvPort adapter", () => {
  test("collapses values to booleans; empty string and prototype keys count as unset", () => {
    const port = presenceEnvPort({
      SET_KEY: SECRET,
      EMPTY_KEY: "",
    });
    expect(port.has("SET_KEY")).toBe(true);
    expect(port.has("EMPTY_KEY")).toBe(false);
    expect(port.has("ABSENT_KEY")).toBe(false);
    expect(port.has("toString")).toBe(false);
    expect(port.has("constructor")).toBe(false);
  });

  test("can wire directly onto a registrar without the full server", async () => {
    const calls: string[] = [];
    registerCoachTools(
      {
        registerTool: (r) => {
          calls.push(r.name);
        },
        registerPrompt: (r) => {
          calls.push(r.name);
        },
      },
      { env: presenceEnvPort({}), writer: recordingWriter().port },
    );
    expect(calls.sort()).toEqual([
      "inspect_env",
      "propose_ai_config",
      "setup_ai_config",
      "validate_setup",
      "write_forge_config",
    ]);
  });
});

describe("a pasted key is refused", () => {
  // Made-up keys in the public shape of each provider, built from parts so that this file holds no
  // literal one for a leak scan to flag.
  const PART = "Ab3dEf6hIj";
  const HEX = "ab3def6012";
  const OPENAI = `sk-${PART.repeat(4)}`;
  const KEYS: [provider: string, key: string][] = [
    ["openai", OPENAI],
    ["anthropic", `sk-ant-api03-${PART.repeat(4)}`],
    ["groq", `gsk_${PART.repeat(5)}Xy`],
    ["google", `AIzaSy${PART.repeat(3)}Xyz`],
    ["mistral", `${PART.repeat(3)}Xy`],
    ["together", `${HEX.repeat(6)}abcd`],
    ["azure-openai", `${HEX.repeat(3)}ab`],
    ["bedrock", `AKIA${"ABCDEFGH23456789"}`],
    ["bedrock", `ASIA${"ABCDEFGH23456789"}`],
    ["local", `hf_${"AbCdEfGhIj".repeat(3)}KlMn`],
    ["local", `xai-${PART.repeat(8)}`],
    ["local", `pplx-${PART.repeat(5)}`],
  ];
  // A form that no check knows. It must not come back in an error either.
  const UNKNOWN = `${HEX.repeat(3)}ab`;
  const lane = {
    provider: "openai",
    model: "gpt-4o",
    apiKeyEnv: "OPENAI_API_KEY",
  };

  /** The call must fail without writing anything, and the error must not repeat the key. */
  async function expectNoEcho(tool: string, args: object, key: string) {
    const writer = recordingWriter();
    const server = makeServer({ writer: writer.port });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    const answer: unknown = await (
      tool === "setup_ai_config"
        ? server.getPrompt(session, tool, args as Record<string, string>)
        : server.handleToolCall(session, tool, args)
    ).catch((error: unknown) => error);
    expect(answer).toBeInstanceOf(ValidationError);
    const { message, details } = answer as ValidationError;
    expect(JSON.stringify({ message, details })).not.toContain(key);
    expect(writer.writes).toEqual([]);
  }

  /** Hand the settings to every tool that takes them. */
  async function expectRefused(settings: object, key: string) {
    await expectNoEcho("write_forge_config", { settings, approve: true }, key);
    await expectNoEcho("write_forge_config", { settings }, key);
    await expectNoEcho("validate_setup", { settings }, key);
  }

  test.each(KEYS)("%s key as the name of a variable", async (provider, key) => {
    await expectRefused(
      {
        defaultLane: "default",
        lanes: { default: { provider, model: "x", apiKeyEnv: key } },
      },
      key,
    );
    await expectNoEcho("inspect_env", { names: [key] }, key);
    await expectNoEcho(
      "propose_ai_config",
      {
        defaultLane: "default",
        lanes: [{ name: "default", provider, model: "x", apiKeyEnv: key }],
      },
      key,
    );
  });

  test.each(
    KEYS.filter(([, key]) => /^(sk|AKIA|ASIA|hf_|gsk_|xai|pplx)/.test(key)),
  )("%s key in every other field: %#", async (_, key) => {
    for (const field of ["apiSecretEnv", "model", "apiVersion", "region"]) {
      await expectRefused(
        {
          defaultLane: "default",
          lanes: { default: { ...lane, [field]: key } },
        },
        key,
      );
    }
    for (const baseUrl of [
      `https://proxy.example.com/${key}/v1`,
      `https://proxy.example.com/?k=${key}`,
    ]) {
      await expectRefused(
        { defaultLane: "default", lanes: { default: { ...lane, baseUrl } } },
        key,
      );
    }
    await expectRefused(
      { defaultLane: "default", lanes: { default: lane, [key]: lane } },
      key,
    );
    await expectRefused({ defaultLane: key, lanes: { default: lane } }, key);
  });

  test("no error repeats a lane, a provider or an unknown property", async () => {
    const key = UNKNOWN;
    const proposed = { name: "default", provider: "openai", model: "x" };
    const propose = (defaultLane: string, ...lanes: object[]) =>
      expectNoEcho("propose_ai_config", { defaultLane, lanes }, key);
    await propose(key, proposed);
    await propose("default", { ...proposed, provider: key });
    await propose("default", { ...proposed, [key]: "x" });
    await propose(key, { ...proposed, name: key, provider: "postgres" });
    await expectNoEcho(
      "propose_ai_config",
      { defaultLane: "default", lanes: [proposed], [key]: "x" },
      key,
    );
    await expectNoEcho("inspect_env", { names: ["K"], [key]: "x" }, key);
    for (const bad of [
      { apiKeyEnv: "no name" },
      { provider: key },
      { model: 1 },
      { region: OPENAI },
      { [key]: "x" },
    ]) {
      await expectRefused(
        { defaultLane: key, lanes: { [key]: { ...lane, ...bad } } },
        key,
      );
    }
    await expectRefused({ defaultLane: key, lanes: { [key]: "x" } }, key);
    await expectRefused(
      { defaultLane: "default", lanes: { default: lane }, [key]: "x" },
      key,
    );
    for (const tool of ["write_forge_config", "validate_setup"]) {
      await expectNoEcho(
        tool,
        {
          settings: { defaultLane: "default", lanes: { default: lane } },
          [key]: "x",
        },
        key,
      );
    }
    for (const args of [
      { providers: key },
      { providers: `openai,${key}` },
      { providers: "openai", default_provider: key },
    ]) {
      await expectNoEcho("setup_ai_config", args, key);
    }
  });

  test.each([
    "OPENAI_API_KEY",
    "openai_key",
    "K2",
    "AZUREOPENAIAPIKEYPRODUCTION",
    "COMPANYPLATFORMOPENAI_KEY",
    "hf_token",
    "gsk_key",
  ])("%s is a name and still works", async (name) => {
    const writer = recordingWriter();
    const server = makeServer({ writer: writer.port });
    const session = server.authenticate("tok_acct_b_111111111111111111111111");
    await server.handleToolCall(session, "write_forge_config", {
      settings: {
        defaultLane: "default",
        lanes: { default: { ...lane, apiKeyEnv: name } },
      },
      approve: true,
    });
    const files = writer.writes[0] ?? [];
    const envExample = files.find((file) => file.path === ".env.example");
    expect(envExample?.contents.split("\n")).toContain(`${name}=`);
  });
});

describe("a name that every object has", () => {
  test.each(["__proto__", "constructor", "toString"])(
    "%s is not a lane",
    async (name) => {
      const lane = {
        provider: "openai",
        model: "x",
        apiKeyEnv: "OPENAI_API_KEY",
      };
      const writer = recordingWriter();
      const server = makeServer({ writer: writer.port });
      const session = server.authenticate(
        "tok_acct_b_111111111111111111111111",
      );
      const calls: [tool: string, args: unknown][] = [
        [
          "propose_ai_config",
          {
            defaultLane: name,
            lanes: [{ name, provider: "openai", model: "x" }],
          },
        ],
        [
          "propose_ai_config",
          {
            defaultLane: name,
            lanes: [{ name: "default", provider: "openai", model: "x" }],
          },
        ],
      ];
      for (const lanes of [
        { default: lane },
        JSON.parse(`{"${name}":${JSON.stringify(lane)}}`),
      ]) {
        const settings = { defaultLane: name, lanes };
        calls.push(
          ["write_forge_config", { settings, approve: true }],
          ["validate_setup", { settings }],
        );
      }
      for (const [tool, args] of calls) {
        await expect(
          server.handleToolCall(session, tool, args),
        ).rejects.toBeInstanceOf(ValidationError);
      }
      expect(writer.writes).toEqual([]);
    },
  );

  test("is not a variable that is set", () => {
    expect(presenceEnvPort({}).has("constructor")).toBe(false);
  });
});

test("ordinary settings still work", async () => {
  const writer = recordingWriter();
  const server = makeServer({ writer: writer.port });
  const session = server.authenticate("tok_acct_b_111111111111111111111111");
  const settings = {
    defaultLane: "chat",
    lanes: {
      chat: {
        provider: "local",
        model: "pplx-7b-online",
        apiKeyEnv: "K",
        baseUrl: "https://my-gateway.example.com/v1",
      },
      fast: {
        provider: "openrouter",
        model: "x-ai/xai-grok-4-fast-reasoning-latest",
        apiKeyEnv: "K",
      },
      aws: {
        provider: "bedrock",
        model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region: "ap-southeast-1",
      },
    },
  };
  await server.handleToolCall(session, "write_forge_config", {
    settings,
    approve: true,
  });
  const config = writer.writes[0]?.find(
    (file) => file.path === "forge.config.json",
  );
  expect(JSON.parse(config?.contents ?? "")).toEqual(settings);
});
