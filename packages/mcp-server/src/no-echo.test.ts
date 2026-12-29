// No error of this package repeats what the caller wrote: an agent may have pasted a key as a name, a
// value or an unknown property. `stdio.test.ts` and `coach.test.ts` cover the module tools and the
// coach. Here: the design-system tools, the run tools, the compliance prompt and the discovery server.
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  darkTheme,
  functionalDark,
  functionalLight,
  fonts,
  lightTheme,
} from "@caisson-sh/ui/tokens";
import { CaissonError } from "@caisson-sh/kernel";
import { loadBaseManifest } from "@caisson-sh/ds-manifest";
import { loadRegistryIndex } from "@caisson-sh/registry-schema";
import {
  createDiscoveryServer,
  createMcpServer,
  registerCompliancePrompts,
  type DesignTokens,
} from "./index.ts";

// Made up: one form that is known as a key, and one that is not.
const KEYS = [`sk-${"Ab3dEf6hIj".repeat(4)}`, `${"ab3def6012".repeat(3)}ab`];
const BASE = loadBaseManifest();
const TOKENS: DesignTokens = {
  themes: { dark: darkTheme, light: lightTheme },
  functional: { dark: functionalDark, light: functionalLight },
  fonts: { sans: fonts.sans, mono: fonts.mono },
};
const INDEX = loadRegistryIndex({ schemaVersion: 1, modules: [] });
const TOKEN = "tok_acct_a_000000000000000000000000";

let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("the authenticated server", () => {
  const server = createMcpServer({
    tokens: [{ token: TOKEN, accountId: "acct_a" }],
    index: INDEX,
    onGenerate: async () => ({ generationId: "gen_x" }),
    dsManifest: { baseManifest: BASE, proManifest: BASE, tokens: TOKENS },
    runTools: { runStart: async () => ({}), runStatus: async () => ({}) },
  });
  registerCompliancePrompts(server, INDEX);
  const session = server.authenticate(TOKEN);

  test.each(KEYS)("repeats nothing of the caller: %#", async (key) => {
    const file = { path: "a.tsx", contents: "" };
    const theme = { mode: "dark", file: "t.ts", theme: {}, fn: {} };
    const calls: [tool: string, args: unknown][] = [
      ["describe_component", { name: key }],
      ["describe_component", { name: "Button", [key]: "x" }],
      ["describe_pro_component", { name: key }],
      ["describe_pro_component", { name: "Button", [key]: "x" }],
      ["check_usage", { files: [file], [key]: "x" }],
      ["check_usage", { files: [{ ...file, [key]: "x" }] }],
      [
        "check_usage",
        { files: [file], themes: [{ ...theme, theme: { [key]: 1 } }] },
      ],
      [
        "check_usage",
        { files: [file], themes: [{ ...theme, fn: { [key]: 1 } }] },
      ],
      ["run_start", { prompt: "x", [key]: "x" }],
      ["run_status", { runId: "x", [key]: "x" }],
    ];
    const prompt = "compliance_evidence_walkthrough";
    const answers = [
      ...calls.map(([tool, args]) =>
        server.handleToolCall(session, tool, args),
      ),
      server.getPrompt(session, prompt, { framework: key }),
      server.getPrompt(session, prompt, { [key]: "x" }),
    ];
    for (const [i, answer] of (await Promise.allSettled(answers)).entries()) {
      const error = answer.status === "rejected" ? answer.reason : undefined;
      expect([i, error instanceof CaissonError]).toEqual([i, true]);
      const said = JSON.stringify([error.message, error.details]);
      expect([i, said.includes(key)]).toEqual([i, false]);
    }
  });

  test("an error still says which argument is wrong", async () => {
    const wrong = { files: [], themes: [{ mode: 1 }] };
    const error: unknown = await server
      .handleToolCall(session, "check_usage", wrong)
      .catch((e: unknown) => e);
    expect(JSON.stringify((error as CaissonError).details)).toContain(
      '"path":"themes.0.mode"',
    );
  });
});

test.each(KEYS)(
  "the discovery server repeats nothing of the caller: %#",
  async (key) => {
    const server = createDiscoveryServer({ manifest: BASE, tokens: TOKENS });
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    client = new Client({ name: "no-echo-test", version: "0.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    for (const [name, args] of [
      [key, {}],
      ["describe_component", { name: key }],
      ["describe_component", { name: "Button", [key]: "x" }],
    ] as const) {
      const answer = await client.callTool({ name, arguments: args });
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer)).not.toContain(key);
    }
  },
);
