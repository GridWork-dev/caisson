// The SDK checks a request before any handler of this package runs, and names what it found in its error.
// Here a pasted key stands in every place of every kind of request, sent through the real transports: the
// SDK's stdio transport over two streams, and HTTP over a socket. No answer may contain it. (The `id` of a
// request does come back. JSON-RPC asks for that.)
import { request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadBaseManifest } from "@caisson-sh/ds-manifest";
import { loadRegistryIndex } from "@caisson-sh/registry-schema";
import {
  darkTheme,
  fonts,
  functionalDark,
  functionalLight,
  lightTheme,
} from "@caisson-sh/ui/tokens";
import {
  createHttpMcpHandler,
  runDiscoveryServer,
  runStdioServer,
  type McpServerOptions,
} from "./index.ts";
import { createServer } from "node:http";

// Made up: one form that is known as a key, and one that is not.
const KEYS = [`sk-${"Ab3dEf6hIj".repeat(4)}`, `${"ab3def6012".repeat(3)}ab`];
const TOKEN = "tok_acct_a_000000000000000000000000";
const DESIGN = {
  baseManifest: loadBaseManifest(),
  tokens: {
    themes: { dark: darkTheme, light: lightTheme },
    functional: { dark: functionalDark, light: functionalLight },
    fonts: { sans: fonts.sans, mono: fonts.mono },
  },
};
const MCP: McpServerOptions = {
  tokens: [{ token: TOKEN, accountId: "acct_a" }],
  index: loadRegistryIndex({ schemaVersion: 1, modules: [] }),
  onGenerate: async () => ({ generationId: "gen_x" }),
  dsManifest: DESIGN,
  coach: { env: { has: () => false }, writer: { write: async () => {} } },
};

interface Message {
  method: string;
  params?: Record<string, unknown>;
}
type Answer = { error?: { message: string }; result?: { isError?: boolean } };

/** Requests with the key in a place where the request is wrong. All of them must be refused. */
function wrong(key: string): Message[] {
  const odd = { [key]: 1 };
  const start = { clientInfo: { name: "x", version: "1" } };
  return [
    { method: "tools/call", params: { name: key } },
    { method: "tools/call", params: { name: odd } },
    { method: "tools/call", params: { arguments: odd } },
    {
      method: "tools/call",
      params: { name: "list_components", arguments: key },
    },
    {
      method: "tools/call",
      params: { name: "describe_component", arguments: odd },
    },
    {
      method: "tools/call",
      params: { name: "describe_component", arguments: { name: key } },
    },
    {
      method: "tools/call",
      params: { name: "x", _meta: { progressToken: odd } },
    },
    { method: "prompts/get", params: { name: key } },
    { method: "prompts/get", params: { name: odd } },
    {
      method: "prompts/get",
      params: { name: "setup_ai_config", arguments: odd },
    },
    {
      method: "prompts/get",
      params: { name: "setup_ai_config", arguments: { [key]: "x" } },
    },
    {
      method: "prompts/get",
      params: { name: "setup_ai_config", arguments: { providers: odd } },
    },
    {
      method: "prompts/get",
      params: { name: "setup_ai_config", arguments: { providers: key } },
    },
    { method: "resources/read", params: { uri: key } },
    { method: "resources/read", params: { uri: odd } },
    { method: "resources/read", params: odd },
    { method: "resources/subscribe", params: { uri: key } },
    { method: "tools/list", params: { cursor: odd } },
    { method: "prompts/list", params: { cursor: odd } },
    { method: "resources/list", params: { cursor: odd } },
    {
      method: "initialize",
      params: { ...start, protocolVersion: odd, capabilities: {} },
    },
    {
      method: "initialize",
      params: {
        ...start,
        protocolVersion: "x",
        capabilities: { experimental: odd },
      },
    },
    { method: "completion/complete", params: { ref: odd } },
    { method: "logging/setLevel", params: { level: key } },
    { method: "ping", params: { _meta: { progressToken: odd } } },
    { method: key },
  ];
}

/** Requests that are fine although they carry the key. The answer still does not repeat it. */
function fine(key: string): Message[] {
  return [
    { method: "tools/list", params: { [key]: 1 } },
    {
      method: "initialize",
      params: {
        protocolVersion: key,
        capabilities: {},
        clientInfo: { name: key, version: "1" },
      },
    },
  ];
}

/** What stands for the silence after a line the transport could not read as a message. */
const NO_ANSWER = JSON.stringify({ error: { message: "" } });

type Ask = (message: Message) => Promise<string>;

async function expectNoKey(ask: Ask, messages: Message[], refused: boolean) {
  const key = KEYS.find((k) => JSON.stringify(messages).includes(k)) ?? "";
  expect(key).not.toBe("");
  for (const message of messages) {
    const said = await ask(message);
    const answer = JSON.parse(said) as Answer;
    const failed =
      answer.error !== undefined || answer.result?.isError === true;
    expect([message.method, failed]).toEqual([message.method, refused]);
    expect([message.method, said.includes(key)]).toEqual([
      message.method,
      false,
    ]);
  }
}

/** A server on the SDK's stdio transport. The streams stand for the pipes of the process. */
async function overStdio(
  run: (transport: StdioServerTransport) => Promise<unknown>,
): Promise<Ask> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  await run(new StdioServerTransport(stdin, stdout));
  let id = 0;
  return async (message) => {
    // A line that is no message at all gets no answer, so the next answer belongs to `message`.
    stdin.write(`{"${KEYS[0]}": not JSON\n`);
    const request = { jsonrpc: "2.0", id: ++id, ...message };
    stdin.write(`${JSON.stringify(request)}\n`);
    if (!JSONRPCMessageSchema.safeParse(request).success) return NO_ANSWER;
    return (await lines.next()).value as string;
  };
}

const NEVER_KNOWN = new Set([
  "prompts/get",
  "prompts/list",
  "resources/read",
  "resources/list",
]);

describe.each(KEYS)("a pasted key never comes back: %#", (key) => {
  test("stdio", async () => {
    const ask = await overStdio((t) =>
      runStdioServer({ mcp: MCP, bearer: TOKEN }, t),
    );
    await expectNoKey(ask, wrong(key), true);
    await expectNoKey(ask, fine(key), false);
  });

  test("discovery server", async () => {
    const ask = await overStdio((t) =>
      runDiscoveryServer(
        { manifest: DESIGN.baseManifest, tokens: DESIGN.tokens },
        t,
      ),
    );
    await expectNoKey(ask, wrong(key), true);
    await expectNoKey(ask, fine(key), false);
    // It knows tools only, and says so with a fixed text for everything else.
    for (const message of wrong(key).filter((m) => NEVER_KNOWN.has(m.method))) {
      expect(JSON.parse(await ask(message)).error.message).toBe(
        "Method not found",
      );
    }
  });
});

describe("over HTTP", () => {
  let server: HttpServer;
  let port = 0;

  beforeAll(async () => {
    // The Host header must be known before the handler exists, and it holds the port.
    let handler: ReturnType<typeof createHttpMcpHandler>;
    server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
    handler = createHttpMcpHandler({
      mcp: MCP,
      allowedHosts: [`127.0.0.1:${port}`],
      allowedOrigins: ["https://app.example.test"],
    });
  });
  afterAll(() => void server.close());

  function post(body: unknown, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          port,
          host: "127.0.0.1",
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += String(chunk)));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  }

  const ask: Ask = async (message) => {
    const { text } = await post({ jsonrpc: "2.0", id: 1, ...message });
    // The answer comes as one server-sent event.
    return /^data: (.*)$/m.exec(text)?.[1] ?? text;
  };

  test.each(KEYS)("a pasted key never comes back: %#", async (key) => {
    await expectNoKey(ask, wrong(key), true);
    await expectNoKey(ask, fine(key), false);
  });

  test.each(KEYS)(
    "nor out of a header or a body that is no message: %#",
    async (key) => {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      for (const [status, body, headers] of [
        [403, list, { host: key }],
        [403, list, { origin: key }],
        [400, list, { "mcp-protocol-version": key }],
        [400, { [key]: 1 }, {}],
        [400, [list, { [key]: 1 }], {}],
        [400, `{"${key}": not JSON`, {}],
        [406, list, { accept: key }],
        [415, list, { "content-type": key }],
        [401, list, { authorization: `Bearer ${key}` }],
      ] as const) {
        const answer = await post(body, headers);
        expect([Object.keys(headers), answer.status]).toEqual([
          Object.keys(headers),
          status,
        ]);
        expect(answer.text).not.toContain(key);
      }
    },
  );

  test("a new client may still ask for a version this server does not know", async () => {
    const [, start] = fine("2099-01-01");
    const answer = await post(
      { jsonrpc: "2.0", id: 1, ...start },
      { "mcp-protocol-version": "2099-01-01" },
    );
    expect(answer.status).toBe(200);
  });
});

test("an error of this package keeps its text and details", async () => {
  const ask = await overStdio((t) =>
    runStdioServer({ mcp: MCP, bearer: TOKEN }, t),
  );
  const answer = JSON.parse(
    await ask({
      method: "prompts/get",
      params: { name: "setup_ai_config", arguments: { providers: "nobody" } },
    }),
  );
  expect(answer.error.data).toEqual({
    code: "validation_error",
    message: "providers has an unknown provider id",
    details: { field: "providers" },
  });
});
