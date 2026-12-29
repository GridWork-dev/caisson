// What a client may read in an error. The MCP SDK checks every request before a handler of this package
// runs, and writes names, values and paths of the request into its own error text. An agent may have
// pasted a key there, and errors end up in agent transcripts. So no text of the SDK leaves the server:
// an error keeps its message and details only if this package approved it, any other gets a fixed text.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
  isInitializeRequest,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { toErrorResponse } from "@caisson-sh/kernel";

const approved = new WeakSet<object>();

/** Any error of this package as a JSON-RPC error. Its text and details may go to the client. */
export function approvedError(err: unknown): McpError {
  const { body } = toErrorResponse(err);
  approved.add(body.error);
  return new McpError(ErrorCode.InvalidParams, body.error.message, body.error);
}

const FIXED_TEXT: ReadonlyMap<number, string> = new Map([
  [ErrorCode.ParseError, "Parse error"],
  [ErrorCode.InvalidRequest, "Invalid request"],
  [ErrorCode.MethodNotFound, "Method not found"],
  [ErrorCode.InvalidParams, "Invalid parameters"],
]);

function withFixedText(message: JSONRPCMessage): JSONRPCMessage {
  if (!("error" in message)) return message;
  const { code, data } = message.error;
  if (typeof data === "object" && data !== null && approved.has(data)) {
    return message;
  }
  const text =
    FIXED_TEXT.get(code) ??
    "The request could not be handled. Check its parameters.";
  return { ...message, error: { code, message: text } };
}

/** The SDK's `Server`, except that an error it wrote itself is sent with a fixed text. */
export class FixedTextServer extends Server {
  override async connect(transport: Transport): Promise<void> {
    const send = transport.send.bind(transport);
    transport.send = (message, options) =>
      send(withFixedText(message), options);
    await super.connect(transport);
  }
}

/**
 * The three headers the SDK's HTTP transport repeats when it refuses them. Same checks, same status,
 * without the value. `undefined` when all three are fine.
 */
export function refusedHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  body: unknown,
  allowed: { hosts: readonly string[]; origins: readonly string[] },
): { status: number; body: object } | undefined {
  const refuse = (status: number, message: string) => ({
    status,
    body: { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
  });
  const { host, origin } = headers;
  if (typeof host !== "string" || !allowed.hosts.includes(host)) {
    return refuse(403, "Invalid Host header");
  }
  if (origin && !allowed.origins.includes(String(origin))) {
    return refuse(403, "Invalid Origin header");
  }
  const version = headers["mcp-protocol-version"];
  // An initialize request negotiates the version, so the SDK does not look at the header then.
  const starts = (Array.isArray(body) ? body : [body]).some(
    isInitializeRequest,
  );
  if (
    version !== undefined &&
    !starts &&
    !SUPPORTED_PROTOCOL_VERSIONS.includes(String(version))
  ) {
    return refuse(
      400,
      `Unsupported protocol version (supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
    );
  }
  return undefined;
}
