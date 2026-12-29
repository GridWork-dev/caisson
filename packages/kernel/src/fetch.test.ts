import { afterAll, describe, expect, test } from "bun:test";
import { fetchWithTimeout } from "./fetch.ts";

// Loopback server (not external) — exercises the AbortController timeout path deterministically.
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/slow") {
      await Bun.sleep(200);
      return new Response("slow");
    }
    if (url.pathname === "/stalled-body") {
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode("{"));
          },
        }),
      );
    }
    return new Response("fast");
  },
});
const base = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

describe("fetchWithTimeout", () => {
  test("resolves a fast response within the budget", async () => {
    const res = await fetchWithTimeout(`${base}/fast`, {}, { timeoutMs: 1000 });
    expect(await res.text()).toBe("fast");
  });

  test("aborts when the budget is exceeded", async () => {
    await expect(
      fetchWithTimeout(`${base}/slow`, {}, { timeoutMs: 20 }),
    ).rejects.toThrow();
  });

  test("a caller's signal also ends a body that never comes", async () => {
    const caller = new AbortController();
    const res = await fetchWithTimeout(`${base}/stalled-body`, {
      signal: caller.signal,
    });
    const body = res.text();
    caller.abort(new Error("body took too long"));
    await expect(body).rejects.toThrow("body took too long");
  });

  test("the abort signal of a Request is honoured", async () => {
    const caller = new AbortController();
    const pending = fetchWithTimeout(
      new Request(`${base}/slow`, { signal: caller.signal }),
      {},
      { timeoutMs: 5_000 },
    );
    caller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
  });
});
