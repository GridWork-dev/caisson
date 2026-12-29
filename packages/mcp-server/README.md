# @caisson-sh/mcp-server

Lets a coding agent look up `@caisson-sh` packages and UI components, and ask your code to start a project. It is an MCP server (a program that gives tools to AI agents) that you run yourself.

## Install

```sh
npm install @caisson-sh/mcp-server @caisson-sh/registry-schema @modelcontextprotocol/sdk
```

Runs on a server or your own machine (Node or Bun), not in a browser.

## Example

The server checks what an agent asks for against your list of packages:

```ts
import { createStdioMcpServer } from "@caisson-sh/mcp-server";
import { defineModule, loadRegistryIndex } from "@caisson-sh/registry-schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const manifest = defineModule({
  id: "@caisson-sh/kernel",
  version: "0.10.1",
  license: "Apache-2.0",
  description: "Shared helpers.",
});
const { id, version } = manifest;
const index = loadRegistryIndex({
  schemaVersion: 1,
  modules: [{ id, latest: version, versions: [{ version, manifest }] }],
});

const bearer = "demo-token".padEnd(32, "0"); // Use a random one, from the environment.
const server = createStdioMcpServer({
  bearer,
  mcp: {
    index,
    tokens: [{ token: bearer, accountId: "acct-1" }],
    onGenerate: async ({ selection }) => ({
      generationId: `demo-${selection.projectName}`,
    }),
  },
});

// This client stands in for the coding agent.
const client = new Client({ name: "demo", version: "1.0.0" });
const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

console.log(
  (await client.listTools()).tools.map((tool) => tool.name).join(", "),
);
for (const wanted of [version, "9.9.9"]) {
  const result = await client.callTool({
    name: "generate",
    arguments: { projectName: "my-app", modules: [{ id, version: wanted }] },
  });
  console.log(wanted, result.isError ? "refused" : "accepted");
}
await client.close();
```

Prints:

```text
describe_module, generate, list_modules
0.10.1 accepted
9.9.9 refused
```

In a real server script, call `runStdioServer` with the same options and give your agent the command that starts the script.

One server is ready to use without code. It answers questions about the components in [ui](../ui/README.md). Add it to your agent's MCP settings. The path starts at the folder your agent runs in, so write the full path if that is not your project:

```json
{
  "mcpServers": {
    "caisson-ui": {
      "command": "node",
      "args": ["node_modules/@caisson-sh/mcp-server/dist/discovery-bin.js"]
    }
  }
}
```

## What it gives you

- `runStdioServer`: serves one agent over standard input and output. A wrong token throws before the server starts.
- `runHttpServer`, `createHttpMcpHandler`: the same over HTTP. Each request needs an `Authorization: Bearer` token, or it gets a 401.
- `createMcpServer`: the core without a connection. It takes extra tools, resources and prompts through `registerTool`, `registerResource` and `registerPrompt`.
- `dsManifest` option: tools that describe UI components and check code that uses them (`check_usage`).
- `coach` option: tools that write an AI provider config with the names of environment variables. Values that look like a key are refused.
- `runTools` option: `run_start` and `run_status`, which call your own agent code.
- `createDiscoveryServer`, `runDiscoveryServer`: the ready-made component server, with your own data. It has no sign-in.

## What it does not do

- It does not create projects. `generate` checks the request and calls your `onGenerate`. The generator is in [cli](../cli/README.md).
- It has no list of packages of its own. Read the one that comes with `@caisson-sh/cli`: `loadRegistryIndexFromFile("node_modules/@caisson-sh/cli/registry-index.json")`.
- It does not store or issue tokens. You pass them as plain text when you create it, 32 characters or more each. There is no function to add or revoke one later, and there are no roles: every token can use every tool.
- It does not limit requests unless you pass `checkRateLimit`. Attempts with a wrong token never reach that function, so limit those in front of the server.
- `runStdioServer` and `runHttpServer` build their own core and cannot serve tools you added to yours. For those you write the connection yourself.
- It writes no log. `audit.logArgs` on a tool is only a label.
- It does not tell the agent which arguments a tool takes. The tool list says only "an object", so describe the arguments in your agent's instructions. Wrong ones come back as an error.
- `runHttpServer` speaks plain HTTP, so put a proxy with TLS in front of it. It refuses requests over 256 KB. `allowedHosts` must match the `Host` header exactly, port included. `allowedOrigins` is checked only when a request has an `Origin` header.
- The `coach` tools cannot find every pasted key. The check is a help, not a guarantee. It knows common key forms only, so look through `forge.config.json` and `.env.example` before you commit them.
- `write_forge_config` writes only with `approve: true`, but the agent sets that itself. Have your agent program ask a person first.

## Where it runs

- `@caisson-sh/mcp-server`: Node and Bun. It does not work in a browser bundle.
- It needs no database and no account. npm also installs `@caisson-sh/ui`, which asks for `react`, `react-dom` and `lucide-react`.

## Status

Version 2.0.0, not released yet. npm has 1.0.1, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
