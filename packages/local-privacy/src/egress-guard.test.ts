// Tests for the privacy gate / egress guard. In-process, deterministic, NO live network: the one
// test that exercises the allowed path stubs `globalThis.fetch` so it proves the guard ROUTES
// through the kernel `fetchWithTimeout` without opening a socket, and the block-path tests assert
// no stubbed fetch is ever called (the block fires before the network).
import { afterEach, describe, expect, test } from "bun:test";
import { AuthzError, ValidationError } from "@caisson-sh/kernel";
import { EgressGuard, createEgressGuard } from "./egress-guard.ts";
import {
  ZERO_EGRESS_POLICY,
  localOnlyPolicy,
  parsePrivacyPolicy,
  privacyPolicySchema,
} from "./policy.ts";

// ── globalThis.fetch stub harness (no real network ever leaves CI) ──────────────────────────────
const realFetch = globalThis.fetch;
let fetchCalls: string[] = [];

/** Install a fetch stub that records call URLs and returns a canned 200; returns the call log. */
function stubFetch(status = 200): string[] {
  fetchCalls = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    fetchCalls.push(url);
    return Promise.resolve(new Response("ok", { status }));
  }) as typeof fetch;
  return fetchCalls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const MODEL_HOST = "huggingface.co";
const RENTED_HOST = "inference.caisson.example";

function guardWithBothSinks(): EgressGuard {
  return new EgressGuard(
    localOnlyPolicy([
      { host: MODEL_HOST, kind: "model-fetch" },
      { host: RENTED_HOST, kind: "rented-backend" },
    ]),
  );
}

describe("privacyPolicySchema (Zod .strict() allowlist)", () => {
  test("a local-only policy with sanctioned sinks parses + normalizes the host", () => {
    const policy = parsePrivacyPolicy({
      privacy: "local-only",
      allowlist: [{ host: "  HuggingFace.CO ", kind: "model-fetch" }],
    });
    expect(policy.privacy).toBe("local-only");
    expect(policy.allowlist[0]?.host).toBe("huggingface.co");
  });

  test("an omitted allowlist defaults to zero egress ([])", () => {
    const policy = parsePrivacyPolicy({ privacy: "local-only" });
    expect(policy.allowlist).toEqual([]);
  });

  test("an unknown top-level key fails closed (.strict)", () => {
    expect(() =>
      parsePrivacyPolicy({
        privacy: "local-only",
        allowlist: [],
        hosted: true,
      }),
    ).toThrow(ValidationError);
  });

  test("an unknown key inside a sink fails closed (.strict)", () => {
    expect(() =>
      parsePrivacyPolicy({
        privacy: "local-only",
        allowlist: [{ host: MODEL_HOST, kind: "model-fetch", weight: 1 }],
      }),
    ).toThrow(ValidationError);
  });

  test("an unknown privacy mode is rejected (no hosted posture by config)", () => {
    expect(() =>
      parsePrivacyPolicy({ privacy: "hosted", allowlist: [] }),
    ).toThrow(ValidationError);
  });

  test("an unsanctioned sink kind is rejected (closed kind enum)", () => {
    expect(() =>
      parsePrivacyPolicy({
        privacy: "local-only",
        allowlist: [{ host: MODEL_HOST, kind: "analytics" }],
      }),
    ).toThrow(ValidationError);
  });

  test.each([
    ["https://x.com", "scheme"],
    ["host:443", "port"],
    ["host/path", "path"],
    ["a_b.com", "underscore"],
    ["", "empty"],
  ])("a non-bare-hostname (%s, %s) is rejected", (host) => {
    expect(() =>
      parsePrivacyPolicy({
        privacy: "local-only",
        allowlist: [{ host, kind: "model-fetch" }],
      }),
    ).toThrow(ValidationError);
  });

  test("ZERO_EGRESS_POLICY is local-only with an empty allowlist", () => {
    expect(ZERO_EGRESS_POLICY.privacy).toBe("local-only");
    expect(ZERO_EGRESS_POLICY.allowlist).toEqual([]);
    // nothing can add a host to the shared value.
    expect(() =>
      ZERO_EGRESS_POLICY.allowlist.push({
        host: "evil.example.com",
        kind: "model-fetch",
      }),
    ).toThrow(TypeError);
    // and it round-trips through the schema unchanged.
    expect(privacyPolicySchema.safeParse(ZERO_EGRESS_POLICY).success).toBe(
      true,
    );
  });
});

describe("EgressGuard.assertAllowed (the pure, fail-closed decision)", () => {
  test("empty allowlist ⇒ EVERY host blocked (zero egress)", () => {
    const guard = new EgressGuard(ZERO_EGRESS_POLICY);
    expect(() =>
      guard.assertAllowed(`https://${MODEL_HOST}/model.onnx`),
    ).toThrow(AuthzError);
    expect(() =>
      guard.assertAllowed(`https://${RENTED_HOST}/v1/embed`),
    ).toThrow(AuthzError);
  });

  test("an allowlisted host returns the parsed URL", () => {
    const guard = guardWithBothSinks();
    const url = guard.assertAllowed(
      `https://${MODEL_HOST}/model.onnx?rev=main`,
    );
    expect(url).toBeInstanceOf(URL);
    expect(url.hostname).toBe(MODEL_HOST);
  });

  test("host match is case-insensitive", () => {
    const guard = guardWithBothSinks();
    expect(() =>
      guard.assertAllowed(`https://HUGGINGFACE.CO/model.onnx`),
    ).not.toThrow();
  });

  test("a non-https scheme is blocked even for an allowlisted host", () => {
    const guard = guardWithBothSinks();
    expect(() =>
      guard.assertAllowed(`http://${MODEL_HOST}/model.onnx`),
    ).toThrow(AuthzError);
  });

  test.each(["data:text/plain,leak", "file:///etc/passwd"])(
    "a non-http(s) scheme (%s) is blocked",
    (uri) => {
      const guard = guardWithBothSinks();
      expect(() => guard.assertAllowed(uri)).toThrow(AuthzError);
    },
  );

  test("a non-allowlisted host is blocked — no silent hosted fallback", () => {
    const guard = guardWithBothSinks();
    expect(() => guard.assertAllowed("https://evil.example.com/exfil")).toThrow(
      AuthzError,
    );
  });

  test("a malformed URL fails closed (ValidationError)", () => {
    const guard = guardWithBothSinks();
    expect(() => guard.assertAllowed("not a url")).toThrow(ValidationError);
  });

  test("the block error never leaks the request path (only host + scheme)", () => {
    const guard = new EgressGuard(ZERO_EGRESS_POLICY);
    try {
      guard.assertAllowed("https://evil.example.com/secret?token=abc123");
      throw new Error("expected a block");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthzError);
      const details: Record<string, unknown> =
        (err as AuthzError).details ?? {};
      expect(JSON.stringify(details)).not.toContain("token=abc123");
      expect(JSON.stringify(details)).not.toContain("/secret");
      expect(details.host).toBe("evil.example.com");
    }
  });

  test("sinkKindFor reports the sanctioned kind for an allowlisted host", () => {
    const guard = guardWithBothSinks();
    expect(guard.sinkKindFor(MODEL_HOST)).toBe("model-fetch");
    expect(guard.sinkKindFor(RENTED_HOST)).toBe("rented-backend");
    expect(guard.sinkKindFor("evil.example.com")).toBeUndefined();
  });
});

describe("EgressGuard.fetch (wraps kernel fetchWithTimeout)", () => {
  test("a blocked host throws BEFORE any network call (zero egress)", async () => {
    const calls = stubFetch();
    const guard = new EgressGuard(ZERO_EGRESS_POLICY);
    await expect(guard.fetch("https://evil.example.com/exfil")).rejects.toThrow(
      AuthzError,
    );
    expect(calls).toHaveLength(0);
  });

  test("an allowlisted host routes through fetchWithTimeout (stubbed, no real net)", async () => {
    const calls = stubFetch(200);
    const guard = guardWithBothSinks();
    const res = await guard.fetch(`https://${MODEL_HOST}/model.onnx`);
    expect(res.status).toBe(200);
    expect(calls).toEqual([`https://${MODEL_HOST}/model.onnx`]);
  });

  test("guardedFetch (env.fetch shape) blocks a non-allowlisted host", async () => {
    const calls = stubFetch();
    const guard = guardWithBothSinks();
    await expect(
      guard.guardedFetch(new Request("https://evil.example.com/x")),
    ).rejects.toThrow(AuthzError);
    expect(calls).toHaveLength(0);
  });

  test("guardedFetch forwards an allowlisted Request through the chokepoint", async () => {
    const calls = stubFetch(200);
    const guard = guardWithBothSinks();
    const res = await guard.guardedFetch(
      new Request(`https://${RENTED_HOST}/v1/embed`),
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([`https://${RENTED_HOST}/v1/embed`]);
  });
});

describe("createEgressGuard + defensive re-parse (fail-closed)", () => {
  test("createEgressGuard builds a working guard", () => {
    const guard = createEgressGuard(ZERO_EGRESS_POLICY);
    expect(() => guard.assertAllowed("https://x.com/")).toThrow(AuthzError);
  });

  test("a hand-built policy that bypassed the boundary is re-validated at construction", () => {
    // A caller could cast around the type; the guard re-parses and fails closed on a bad host.
    const smuggled = {
      privacy: "local-only",
      allowlist: [{ host: "https://evil.example.com", kind: "model-fetch" }],
    } as unknown as Parameters<typeof createEgressGuard>[0];
    expect(() => createEgressGuard(smuggled)).toThrow(ValidationError);
  });
});

describe("EgressGuard.assertAllowedFor / fetchAs (purpose-bound egress)", () => {
  test("the matching sink kind passes; a mismatched kind is refused naming required + actual", () => {
    const guard = guardWithBothSinks();
    expect(
      guard.assertAllowedFor(
        `https://${RENTED_HOST}/v1/embed`,
        "rented-backend",
      ).hostname,
    ).toBe(RENTED_HOST);

    try {
      guard.assertAllowedFor(
        `https://${MODEL_HOST}/v1/embed`,
        "rented-backend",
      );
      throw new Error("expected AuthzError");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthzError);
      const details: Record<string, unknown> =
        (err as AuthzError).details ?? {};
      expect(details.required).toBe("rented-backend");
      expect(details.actual).toBe("model-fetch");
      expect(details.host).toBe(MODEL_HOST);
    }
  });

  test("a non-allowlisted host is still refused first (assertAllowed runs before the kind gate)", () => {
    const guard = guardWithBothSinks();
    expect(() =>
      guard.assertAllowedFor(
        "https://evil.example.com/embed",
        "rented-backend",
      ),
    ).toThrow(AuthzError);
  });

  test("fetchAs blocks a wrong-kind host BEFORE any network call (the Bearer never leaves)", async () => {
    const calls = stubFetch();
    const guard = guardWithBothSinks();
    await expect(
      guard.fetchAs("rented-backend", `https://${MODEL_HOST}/v1/embed`),
    ).rejects.toThrow(AuthzError);
    expect(calls).toHaveLength(0);
  });

  test("fetchAs routes a matching-kind host through the one fetch seam", async () => {
    const calls = stubFetch(200);
    const guard = guardWithBothSinks();
    const res = await guard.fetchAs(
      "rented-backend",
      `https://${RENTED_HOST}/v1/embed`,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([`https://${RENTED_HOST}/v1/embed`]);
  });
});

describe("guardedFetch with a Request", () => {
  /** What reaches `fetch` for one Request. */
  async function sentFor(init: RequestInit): Promise<RequestInit> {
    let sent: RequestInit = {};
    globalThis.fetch = ((_input: URL, options: RequestInit) => {
      sent = options;
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    await guardWithBothSinks().guardedFetch(
      new Request(`https://${RENTED_HOST}/item/1`, init),
    );
    return sent;
  }

  test("a DELETE without a body is sent without one", async () => {
    expect("body" in (await sentFor({ method: "DELETE" }))).toBe(false);
    const { body } = await sentFor({ method: "DELETE", body: "x" });
    expect(new TextDecoder().decode(body as ArrayBuffer)).toBe("x");
  });

  test("its other settings are kept", async () => {
    const settings = {
      cache: "no-store",
      credentials: "omit",
      keepalive: true,
      mode: "same-origin",
      referrerPolicy: "no-referrer",
    } as const;
    const request = new Request(`https://${RENTED_HOST}/`, settings);
    // Only what this runtime's Request keeps itself can be passed on.
    const kept = Object.entries(settings).filter(
      ([name, value]) => Reflect.get(request, name) === value,
    );
    expect(kept.length).toBeGreaterThan(0);
    expect(await sentFor(settings)).toMatchObject(Object.fromEntries(kept));
  });
});

describe("EgressGuard redirects", () => {
  interface Sent {
    url: string;
    init: RequestInit;
  }
  /** Answer each address with its redirect target, or 200 when it has none. */
  function stubRedirects(
    targets: Record<string, string>,
    status = 302,
  ): Sent[] {
    const sent: Sent[] = [];
    globalThis.fetch = ((input: URL, init: RequestInit) => {
      sent.push({ url: input.href, init });
      const location = targets[input.href];
      return Promise.resolve(
        location === undefined
          ? new Response("ok")
          : new Response(null, { status, headers: { location } }),
      );
    }) as typeof fetch;
    return sent;
  }
  const FILE = `https://${MODEL_HOST}/model.onnx`;

  test.each([
    ["a host that is not listed", "https://evil.example.com/x", AuthzError],
    ["plain http on a listed host", `http://${MODEL_HOST}/x`, AuthzError],
    ["an address that cannot be read", "https://[", ValidationError],
  ])("%s gets no request", async (_name, target, error) => {
    const sent = stubRedirects({ [FILE]: target });
    const guard = guardWithBothSinks();
    for (const call of [
      () => guard.fetch(FILE),
      () => guard.fetch(FILE, { redirect: "follow" }),
      () => guard.fetchAs("model-fetch", FILE),
      () => guard.guardedFetch(new Request(FILE)),
    ]) {
      sent.length = 0;
      await expect(call()).rejects.toThrow(error);
      expect(sent.map((r) => r.url)).toEqual([FILE]);
      // The runtime must not follow it on its own either.
      expect(sent[0]?.init.redirect).toBe("manual");
    }
  });

  test("a listed host is followed, also through a relative address", async () => {
    const moved = `https://${MODEL_HOST}/files/model.onnx`;
    const sent = stubRedirects({ [FILE]: "/files/model.onnx" });
    const headers = { authorization: "Bearer not-real", accept: "*/*" };
    const res = await guardWithBothSinks().fetch(FILE, { headers });
    expect(await res.text()).toBe("ok");
    expect(sent.map((r) => r.url)).toEqual([FILE, moved]);
    expect(new Headers(sent[1]?.init.headers).get("authorization")).toBe(
      "Bearer not-real",
    );
  });

  test("credentials are not sent on to another origin, other headers are", async () => {
    const sent = stubRedirects({ [FILE]: `https://${RENTED_HOST}/model.onnx` });
    await guardWithBothSinks().fetch(FILE, {
      headers: {
        Authorization: "Bearer not-real",
        "api-key": "not-real",
        Cookie: "a=b",
        "X-Amz-Signature": "not-real",
        "X-Session-Id": "not-real",
        "X-Credential": "not-real",
        "X-Password": "not-real",
        range: "bytes=0-9",
      },
    });
    expect([...new Headers(sent[1]?.init.headers).keys()]).toEqual(["range"]);
  });

  test("fetchAs does not follow to a host that is listed for another purpose", async () => {
    const sent = stubRedirects({ [FILE]: `https://${RENTED_HOST}/model.onnx` });
    await expect(
      guardWithBothSinks().fetchAs("model-fetch", FILE),
    ).rejects.toThrow(AuthzError);
    expect(sent).toHaveLength(1);
  });

  test("a request with a body is never redirected, and a loop ends", async () => {
    const guard = guardWithBothSinks();
    const sent = stubRedirects({ [FILE]: "/other" }, 307);
    await expect(
      guard.fetch(FILE, { method: "POST", body: "text" }),
    ).rejects.toThrow(AuthzError);
    expect(sent).toHaveLength(1);

    const loop = stubRedirects({ [FILE]: FILE });
    await expect(guard.fetch(FILE)).rejects.toThrow("too many redirects");
    expect(loop).toHaveLength(11);
  });

  test("a caller that asks for error or manual keeps it", async () => {
    const guard = guardWithBothSinks();
    for (const redirect of ["error", "manual"] as const) {
      const sent = stubRedirects({ [FILE]: "https://evil.example.com/x" });
      expect((await guard.fetch(FILE, { redirect })).status).toBe(302);
      expect(sent.map((r) => r.init.redirect)).toEqual([redirect]);
    }
  });
});

describe("guardedFetch with a Request", () => {
  test("sends its method, headers and body, and lets init override them", async () => {
    let sent: RequestInit = {};
    globalThis.fetch = ((_input: URL, init: RequestInit) => {
      sent = init;
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    const guard = guardWithBothSinks();
    const request = (): Request =>
      new Request(`https://${RENTED_HOST}/v1/embed`, {
        method: "POST",
        headers: { "x-custom": "1" },
        body: "payload",
      });
    await guard.guardedFetch(request());
    expect(sent.method).toBe("POST");
    expect(new Headers(sent.headers).get("x-custom")).toBe("1");
    expect(await new Response(sent.body).text()).toBe("payload");

    await guard.guardedFetch(request(), { method: "PUT", body: "other" });
    expect(sent.method).toBe("PUT");
    expect(await new Response(sent.body).text()).toBe("other");
  });
});
