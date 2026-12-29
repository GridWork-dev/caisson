// The setup coach of @caisson-sh/mcp-server leads an agent to a config. The config is only good if this
// package can build the provider from it, so here the whole way is walked for every provider.
import { describe, expect, test } from "bun:test";
import type { AiSettings, ProviderConfig } from "@caisson-sh/ai-config";
import {
  registerCoachTools,
  type CoachToolRegistrar,
} from "@caisson-sh/mcp-server";
import { providerFor } from "./providers.ts";

type Tool = Parameters<CoachToolRegistrar["registerTool"]>[0];
type Prompt = Parameters<CoachToolRegistrar["registerPrompt"]>[0];

const PROVIDERS: Record<ProviderConfig["provider"], true> = {
  openai: true,
  anthropic: true,
  google: true,
  openrouter: true,
  local: true,
  bedrock: true,
  "azure-openai": true,
  ollama: true,
  groq: true,
  mistral: true,
  together: true,
};
/** What stands for each kind of placeholder in the walkthrough. */
const VALUES: Record<string, string> = {
  model: "some-model",
  "base-url": "https://ai.example.test/v1",
  region: "eu-central-1",
  "api-version": "2024-10-21",
};

describe("the guided setup leads to a provider", () => {
  test.each(Object.keys(PROVIDERS))("%s", async (provider) => {
    const tools = new Map<string, Tool>();
    let prompt: Prompt | undefined;
    registerCoachTools(
      {
        registerTool: (tool) => void tools.set(tool.name, tool),
        registerPrompt: (it) => void (prompt = it),
      },
      { env: { has: () => true }, writer: { write: async () => {} } },
    );
    const guide = await prompt?.handler({ args: { providers: provider } });
    const text = (guide?.messages[0]?.content.text ?? "").replace(
      /<([a-z-]+)-for-[a-z-]+>/g,
      (_, what: string) => VALUES[what] ?? "",
    );
    const start = text.indexOf('{\n  "defaultLane"');
    const args: unknown = JSON.parse(
      text.slice(start, text.indexOf("\n}", start) + 2),
    );
    const propose = tools.get("propose_ai_config");
    if (propose === undefined) throw new Error("the coach has no such tool");
    const { settings } = (await propose.handler({ args })) as {
      settings: AiSettings;
    };
    const lane = settings.lanes[provider];
    if (lane === undefined) throw new Error("no lane came out");
    const model = providerFor(lane, "a-key").languageModel(lane.model);
    expect(model.modelId).toBe("some-model");
  });
});
