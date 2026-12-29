import { afterEach, describe, expect, test } from "bun:test";
import { AuthnError, ConfigError } from "@caisson-sh/kernel";
import { createWorkosSsoProvider } from "./index.ts";

const CONFIG = {
  clientId: "client_123",
  apiKey: "sk_test_workos",
  connectionId: "conn_xyz",
  redirectUri: "https://app.test/callback",
};

describe("createWorkosSsoProvider — config fail-closed", () => {
  test("throws ConfigError when required config is missing", () => {
    expect(() => createWorkosSsoProvider({ ...CONFIG, clientId: "" })).toThrow(
      ConfigError,
    );
    expect(() => createWorkosSsoProvider({ ...CONFIG, apiKey: "" })).toThrow(
      ConfigError,
    );
    expect(() =>
      createWorkosSsoProvider({ ...CONFIG, redirectUri: "" }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({ ...CONFIG, connectionId: "" }),
    ).toThrow(ConfigError);
    // Runtime callers that omit connectionId (JS or pre-0.5.0 callers) get ConfigError, not TypeError.
    const { connectionId: _drop, ...withoutConnectionId } = CONFIG;
    expect(() => createWorkosSsoProvider(withoutConnectionId as never)).toThrow(
      ConfigError,
    );
  });

  test("throws ConfigError on non-https non-loopback, malformed, or credentialed redirectUri and blank connectionId", () => {
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: "http://insecure.example/callback",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: "http://localhost.evil.example/callback",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: "http://127.0.0.2/callback",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: "javascript:alert(1)",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: "not-a-url",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: `https://user:${"pass"}@app.test/callback`,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        redirectUri: `http://user:${"pass"}@localhost:3000/callback`,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createWorkosSsoProvider({
        ...CONFIG,
        connectionId: "   ",
      }),
    ).toThrow(ConfigError);
  });

  test("allows loopback http redirectUri values supported by WorkOS (localhost, 127.0.0.1, [::1])", () => {
    for (const uri of [
      "http://localhost:3000/callback",
      "http://127.0.0.1:3000/callback",
      "http://[::1]:3000/callback",
    ]) {
      const provider = createWorkosSsoProvider({ ...CONFIG, redirectUri: uri });
      const url = new URL(provider.authorizationUrl("state_dev"));
      expect(url.searchParams.get("redirect_uri")).toBe(uri);
    }
  });
});

describe("createWorkosSsoProvider — authorizationUrl", () => {
  test("targets the configured connection and never emits provider=authkit", () => {
    const provider = createWorkosSsoProvider(CONFIG);
    const url = new URL(provider.authorizationUrl("state_def"));
    expect(url.origin + url.pathname).toBe(
      "https://api.workos.com/sso/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe("client_123");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://app.test/callback",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("state_def");
    expect(url.searchParams.get("connection")).toBe("conn_xyz");
    expect(url.searchParams.has("provider")).toBe(false);
  });
});

describe("createWorkosSsoProvider — exchangeCode", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("POSTs the code to /sso/token and maps the response to {userId, email, connectionId, organizationId?}", async () => {
    let capturedUrl: string | undefined;
    let capturedBody: string | undefined;
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      capturedUrl = String(url);
      capturedBody = init?.body;
      return new Response(
        JSON.stringify({
          access_token: "at_1",
          profile: {
            object: "profile",
            id: "prof_1",
            connection_id: "conn_xyz",
            connection_type: "GenericOIDC",
            organization_id: "org_acme",
            email: "person@example.com",
            idp_id: "idp_1",
            role: { slug: "member" },
            custom_attributes: {},
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider(CONFIG);
    const profile = await provider.exchangeCode("code_1");

    expect(profile).toEqual({
      userId: "prof_1",
      email: "person@example.com",
      connectionId: "conn_xyz",
      organizationId: "org_acme",
    });
    expect(capturedUrl).toBe("https://api.workos.com/sso/token");
    const body = JSON.parse(capturedBody ?? "{}") as Record<string, unknown>;
    expect(body).toEqual({
      client_id: "client_123",
      client_secret: "sk_test_workos",
      code: "code_1",
      grant_type: "authorization_code",
    });
  });

  test("throws without leaking the response body on a non-ok response", async () => {
    globalThis.fetch = (async () =>
      new Response("client_secret sk_test_workos is invalid", {
        status: 401,
      })) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider(CONFIG);
    await expect(provider.exchangeCode("bad_code")).rejects.toThrow(
      "WorkOS SSO code exchange failed",
    );
  });

  test("rejects a malformed token response (missing required profile field)", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "at_1",
          profile: { object: "profile" },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider(CONFIG);
    await expect(provider.exchangeCode("code_1")).rejects.toThrow();
  });

  test("rejects a profile whose connection_id does not match the configured connectionId", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "at_1",
          profile: {
            object: "profile",
            id: "prof_attacker",
            connection_id: "conn_OTHER_CORP",
            connection_type: "SAML",
            email: "attacker@other.example",
            idp_id: "idp_1",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider({
      ...CONFIG,
      connectionId: "conn_corp_a",
    });
    await expect(
      provider.exchangeCode("code_from_other_connection"),
    ).rejects.toBeInstanceOf(AuthnError);
  });

  test("accepts a profile whose connection_id matches the configured connectionId", async () => {
    let seenRedirect: string | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response(
        JSON.stringify({
          access_token: "at_1",
          profile: {
            object: "profile",
            id: "prof_ok",
            connection_id: "conn_corp_a",
            connection_type: "SAML",
            email: "member@corp-a.example",
            idp_id: "idp_1",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider({
      ...CONFIG,
      connectionId: "conn_corp_a",
    });
    const profile = await provider.exchangeCode("code_ok");
    expect(profile).toEqual({
      userId: "prof_ok",
      email: "member@corp-a.example",
      connectionId: "conn_corp_a",
    });
    expect(seenRedirect).toBe("error");
  });

  test("tolerates null organization_id and documented WorkOS extra fields while returning connectionId", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "at_1",
          token_type: "Bearer",
          expires_in: 600,
          profile: {
            object: "profile",
            id: "prof_extra",
            connection_id: "conn_corp_b",
            connection_type: "OktaSAML",
            organization_id: null,
            email: "member@corp-b.example",
            idp_id: "idp_2",
            roles: [{ slug: "member" }],
            groups: ["engineering"],
            raw_attributes: { department: "security" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const provider = createWorkosSsoProvider({
      ...CONFIG,
      connectionId: "conn_corp_b",
    });
    const profile = await provider.exchangeCode("code_extra");
    expect(profile).toEqual({
      userId: "prof_extra",
      email: "member@corp-b.example",
      connectionId: "conn_corp_b",
    });
    expect("organizationId" in profile).toBe(false);
  });
});
