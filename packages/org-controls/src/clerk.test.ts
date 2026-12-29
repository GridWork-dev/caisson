// `mock.module` replaces `@clerk/backend` in Bun's process-wide module registry — it must be
// registered BEFORE `./clerk.ts` is first imported, so every test imports it via a dynamic
// `await import(...)` inside the test body (never a static top-level import here), matching the
// convention `packages/cli/src/interactive.test.ts` already established for a third-party SDK mock.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, mock, test } from "bun:test";
import { AuthnError, ConfigError } from "@caisson-sh/kernel";

const KEYPAIR_A = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYPAIR_B = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM_A = KEYPAIR_A.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();
const PEM_B = KEYPAIR_B.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();

const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

function signTestJwt(
  privateKey: KeyObject,
  claims: Record<string, unknown>,
  kid = "ins_shared_kid",
  headerOverrides: Record<string, unknown> = {},
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const headerObj: Record<string, unknown> = {
    alg: "RS256",
    typ: "JWT",
    cat: SESSION_TOKEN_CATEGORY,
    kid,
    ...headerOverrides,
  };
  for (const [k, v] of Object.entries(headerObj)) {
    if (v === undefined) delete headerObj[k];
  }
  const header = Buffer.from(JSON.stringify(headerObj)).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({ iat: nowSec - 10, exp: nowSec + 300, ...claims }),
  ).toString("base64url");
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${body}`),
    privateKey,
  ).toString("base64url");
  return `${header}.${body}.${signature}`;
}

type VerifyTokenFn = (token: string, options: unknown) => Promise<unknown>;

let verifyTokenImpl: VerifyTokenFn = async () => {
  throw new Error("verifyTokenImpl not configured for this test");
};

mock.module("@clerk/backend", () => ({
  verifyToken: (token: string, options: unknown) =>
    verifyTokenImpl(token, options),
}));

const PAYLOAD_PERSONAL = { sub: "user_1", sid: "sess_1" };
const PAYLOAD_ORG_ADMIN = {
  sub: "user_2",
  sid: "sess_2",
  o: { id: "org_1", rol: "admin" },
};
const PAYLOAD_ORG_MEMBER = {
  sub: "user_3",
  sid: "sess_3",
  o: { id: "org_2", rol: "member" },
};

describe("Clerk driver — config fail-closed", () => {
  test("createClerkSessionVerifier throws ConfigError when neither jwtKey nor secretKey is supplied", async () => {
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    expect(() => createClerkSessionVerifier({})).toThrow(ConfigError);
  });

  test("createClerkSessionVerifier throws ConfigError on empty-string keys", async () => {
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    expect(() => createClerkSessionVerifier({ jwtKey: "" })).toThrow(
      ConfigError,
    );
  });

  test("verifyClerkSessionClaims throws ConfigError at the free-function call site too", async () => {
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    await expect(verifyClerkSessionClaims("tok", {})).rejects.toThrow(
      ConfigError,
    );
  });

  test("throws ConfigError when authorizedParties is an empty array", async () => {
    const { createClerkSessionVerifier, verifyClerkSessionClaims } =
      await import("./clerk.ts");
    expect(() =>
      createClerkSessionVerifier({ jwtKey: "pem", authorizedParties: [] }),
    ).toThrow(ConfigError);
    await expect(
      verifyClerkSessionClaims("tok", {
        jwtKey: "pem",
        authorizedParties: [],
      }),
    ).rejects.toThrow(ConfigError);
  });
});

describe("verifyClerkSessionClaims", () => {
  test("maps a personal-account session (no active Organization) to userId/sessionId only", async () => {
    verifyTokenImpl = async () => PAYLOAD_PERSONAL;
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    const claims = await verifyClerkSessionClaims("tok", {
      secretKey: "sk_test",
    });
    expect(claims).toEqual({ userId: "user_1", sessionId: "sess_1" });
  });

  test("maps an active-Organization session's o.id/o.rol claims", async () => {
    verifyTokenImpl = async () => PAYLOAD_ORG_ADMIN;
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    const claims = await verifyClerkSessionClaims("tok", {
      secretKey: "sk_test",
    });
    expect(claims).toEqual({
      userId: "user_2",
      sessionId: "sess_2",
      organizationId: "org_1",
      organizationRole: "admin",
    });
  });

  test("throws AuthnError when verifyToken rejects (invalid/expired/bad-signature token)", async () => {
    verifyTokenImpl = async () => {
      throw new Error("invalid signature");
    };
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    await expect(
      verifyClerkSessionClaims("bad", { secretKey: "sk_test" }),
    ).rejects.toThrow(AuthnError);
  });

  test("throws AuthnError when the resolved payload is missing sub or sid (malformed)", async () => {
    verifyTokenImpl = async () => ({ sub: "user_1" }); // no sid
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    await expect(
      verifyClerkSessionClaims("tok", { secretKey: "sk_test" }),
    ).rejects.toThrow(AuthnError);
  });

  test("throws AuthnError when sub or sid is an empty string, not just absent", async () => {
    const { verifyClerkSessionClaims } = await import("./clerk.ts");

    verifyTokenImpl = async () => ({ sub: "", sid: "sess_1" });
    await expect(
      verifyClerkSessionClaims("tok", { secretKey: "sk_test" }),
    ).rejects.toThrow(AuthnError);

    verifyTokenImpl = async () => ({ sub: "user_1", sid: "" });
    await expect(
      verifyClerkSessionClaims("tok", { secretKey: "sk_test" }),
    ).rejects.toThrow(AuthnError);
  });

  test("throws AuthnError when the session status (sts) is pending", async () => {
    verifyTokenImpl = async () => ({
      sub: "user_pending",
      sid: "sess_pending",
      sts: "pending",
    });
    const { verifyClerkSessionClaims, createClerkSessionVerifier } =
      await import("./clerk.ts");
    await expect(
      verifyClerkSessionClaims("tok", { secretKey: "sk_test" }),
    ).rejects.toThrow(AuthnError);
    const verifier = createClerkSessionVerifier({ secretKey: "sk_test" });
    await expect(verifier.verifySession("tok")).rejects.toThrow(AuthnError);

    // Also verified on the local jwtKey path with a real signed token.
    const pendingJwt = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_pending",
      sid: "sess_pending",
      sts: "pending",
    });
    await expect(
      verifyClerkSessionClaims(pendingJwt, { jwtKey: PEM_A }),
    ).rejects.toThrow(AuthnError);
  });

  test("an empty-string o.id is treated as no Organization claim, not a real (empty) accountId", async () => {
    verifyTokenImpl = async () => ({
      sub: "user_1",
      sid: "sess_1",
      o: { id: "", rol: "admin" },
    });
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    const claims = await verifyClerkSessionClaims("tok", {
      secretKey: "sk_test",
    });
    expect(claims.organizationId).toBeUndefined();
  });

  test("never leaks which failure branch fired — both paths throw the same AuthnError message", async () => {
    const { verifyClerkSessionClaims } = await import("./clerk.ts");

    verifyTokenImpl = async () => {
      throw new Error("network down");
    };
    let transportMsg: string | undefined;
    try {
      await verifyClerkSessionClaims("tok", { secretKey: "sk_test" });
    } catch (e) {
      transportMsg = (e as Error).message;
    }

    verifyTokenImpl = async () => ({ sub: "user_1" }); // malformed
    let malformedMsg: string | undefined;
    try {
      await verifyClerkSessionClaims("tok", { secretKey: "sk_test" });
    } catch (e) {
      malformedMsg = (e as Error).message;
    }

    expect(transportMsg).toBe(malformedMsg);
  });

  test("passes secretKey and authorizedParties through to verifyToken, omitting unset keys", async () => {
    let captured: unknown;
    verifyTokenImpl = async (_token, options) => {
      captured = options;
      return PAYLOAD_PERSONAL;
    };
    const { verifyClerkSessionClaims } = await import("./clerk.ts");
    await verifyClerkSessionClaims("tok", {
      secretKey: "sk_test",
      authorizedParties: ["https://caisson.sh"],
    });
    expect(captured).toEqual({
      secretKey: "sk_test",
      authorizedParties: ["https://caisson.sh"],
    });
  });

  test("two jwtKey verifiers in one process stay isolated even when tokens share the same kid", async () => {
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifierA = createClerkSessionVerifier({ jwtKey: PEM_A });
    const verifierB = createClerkSessionVerifier({ jwtKey: PEM_B });

    const tokenA = signTestJwt(
      KEYPAIR_A.privateKey,
      { sub: "user_a", sid: "sess_a" },
      "ins_shared_kid",
    );
    const tokenB = signTestJwt(
      KEYPAIR_B.privateKey,
      { sub: "user_b", sid: "sess_b" },
      "ins_shared_kid",
    );

    // Order 1: A accepts tokenA, then B must still reject tokenA (no cross-instance acceptance).
    await expect(verifierA.verifySession(tokenA)).resolves.toEqual({
      userId: "user_a",
      accountId: "user_a",
      role: "owner",
    });
    await expect(verifierB.verifySession(tokenA)).rejects.toThrow(AuthnError);

    // Order 2: After B sees a foreign token, B must still accept its own tokenB (no cache poisoning),
    // and A must reject tokenB.
    await expect(verifierB.verifySession(tokenB)).resolves.toEqual({
      userId: "user_b",
      accountId: "user_b",
      role: "owner",
    });
    await expect(verifierA.verifySession(tokenB)).rejects.toThrow(AuthnError);
  });

  test("accepts only verified session token kinds and refuses machine, OAuth, opaque, pending, and unknown token kinds", async () => {
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifier = createClerkSessionVerifier({ jwtKey: PEM_A });

    // Accepted session token kinds:
    // 1) active v2 personal session
    const activePersonal = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_1",
      sid: "sess_1",
      sts: "active",
    });
    await expect(verifier.verifySession(activePersonal)).resolves.toEqual({
      userId: "user_1",
      accountId: "user_1",
      role: "owner",
    });

    // 2) older Clerk v1 session token without sts claim (still typ: "JWT")
    const legacySession = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_2",
      sid: "sess_2",
    });
    await expect(verifier.verifySession(legacySession)).resolves.toEqual({
      userId: "user_2",
      accountId: "user_2",
      role: "owner",
    });

    // 3) active org admin session
    const orgAdmin = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_3",
      sid: "sess_3",
      sts: "active",
      o: { id: "org_1", rol: "admin" },
    });
    await expect(verifier.verifySession(orgAdmin)).resolves.toEqual({
      userId: "user_3",
      accountId: "org_1",
      role: "owner",
    });

    // 4) active org member session and org session without rol (least privilege -> seat)
    const orgMember = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_4",
      sid: "sess_4",
      sts: "active",
      o: { id: "org_1", rol: "member" },
    });
    await expect(verifier.verifySession(orgMember)).resolves.toEqual({
      userId: "user_4",
      accountId: "org_1",
      role: "seat",
    });
    const orgNoRole = signTestJwt(KEYPAIR_A.privateKey, {
      sub: "user_5",
      sid: "sess_5",
      sts: "active",
      o: { id: "org_1" },
    });
    await expect(verifier.verifySession(orgNoRole)).resolves.toEqual({
      userId: "user_5",
      accountId: "org_1",
      role: "seat",
    });

    // Refused token kinds (no cat / ID token, JWT template, machine, OAuth, opaque, handshake,
    // pending/unknown status, unknown/empty/null/list header cat, unknown/missing typ, missing sid):
    const refusedTokens: ReadonlyArray<readonly [string, string]> = [
      [
        "token without cat header (e.g. OIDC ID token with sid)",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1", sts: "active" },
          "ins_shared_kid",
          { cat: undefined },
        ),
      ],
      [
        "JWT template token (cat: cl_B7d4PD222AAA) with sid",
        signTestJwt(
          KEYPAIR_A.privateKey,
          {
            sub: "user_1",
            sid: "sess_1",
            sts: "active",
            o: { id: "org_1", rol: "admin" },
          },
          "ins_shared_kid",
          { cat: "cl_B7d4PD222AAA" },
        ),
      ],
      [
        "M2M JWT with cat + mch_ subject claiming org admin",
        signTestJwt(
          KEYPAIR_A.privateKey,
          {
            sub: "mch_1",
            sid: "sess_forged",
            o: { id: "org_victim", rol: "admin" },
          },
          "ins_shared_kid",
          { cat: "cl_B7d4PD333AAA" },
        ),
      ],
      [
        "M2M JWT with cat even with user_ subject",
        signTestJwt(
          KEYPAIR_A.privateKey,
          {
            sub: "user_1",
            sid: "sess_1",
            o: { id: "org_victim", rol: "admin" },
          },
          "ins_shared_kid",
          { cat: "cl_B7d4PD333AAA" },
        ),
      ],
      [
        "M2M JWT with session cat but mch_ subject",
        signTestJwt(KEYPAIR_A.privateKey, {
          sub: "mch_1",
          sid: "sess_forged",
          o: { id: "org_victim", rol: "admin" },
        }),
      ],
      [
        "M2M JWT without cat header using mch_ subject",
        signTestJwt(
          KEYPAIR_A.privateKey,
          {
            sub: "mch_1",
            sid: "sess_forged",
            o: { id: "org_victim", rol: "admin" },
          },
          "ins_shared_kid",
          { cat: undefined },
        ),
      ],
      [
        "OAuth access token (typ: at+jwt)",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1", scp: "read:org" },
          "ins_shared_kid",
          { typ: "at+jwt" },
        ),
      ],
      [
        "OAuth access token (typ: application/at+jwt)",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { typ: "application/at+jwt" },
        ),
      ],
      [
        "OAuth access token (typ: oauth+jwt)",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { typ: "oauth+jwt" },
        ),
      ],
      [
        "OAuth scope claim with session cat",
        signTestJwt(KEYPAIR_A.privateKey, {
          sub: "user_1",
          sid: "sess_1",
          scp: "read:org",
        }),
      ],
      [
        "legacy ignore category (cl_I7d4PD111III)",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { cat: "cl_I7d4PD111III" },
        ),
      ],
      [
        "unknown token category header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { cat: "cl_unknown_future_token" },
        ),
      ],
      [
        "empty string category header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { cat: "" },
        ),
      ],
      [
        "null category header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { cat: null },
        ),
      ],
      [
        "array category header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { cat: [SESSION_TOKEN_CATEGORY] },
        ),
      ],
      [
        "handshake token with session cat but no sub/sid",
        signTestJwt(KEYPAIR_A.privateKey, {
          handshake: ["__client_uat=0"],
        }),
      ],
      [
        "unknown JWT typ header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { typ: "custom+jwt" },
        ),
      ],
      [
        "JWT missing typ header",
        signTestJwt(
          KEYPAIR_A.privateKey,
          { sub: "user_1", sid: "sess_1" },
          "ins_shared_kid",
          { typ: undefined },
        ),
      ],
      [
        "pending session status",
        signTestJwt(KEYPAIR_A.privateKey, {
          sub: "user_1",
          sid: "sess_1",
          sts: "pending",
        }),
      ],
      [
        "unknown session status",
        signTestJwt(KEYPAIR_A.privateKey, {
          sub: "user_1",
          sid: "sess_1",
          sts: "revoked",
        }),
      ],
      [
        "token missing session id (sid)",
        signTestJwt(KEYPAIR_A.privateKey, {
          sub: "user_1",
          o: { id: "org_1", rol: "admin" },
        }),
      ],
      ["opaque API key", "ak_live_example"],
      ["opaque OAuth token", "oat_example"],
      ["opaque M2M token", "mt_example"],
      ["opaque machine subject token", "mch_example"],
    ];

    for (const [label, tok] of refusedTokens) {
      await expect(verifier.verifySession(tok), label).rejects.toThrow(
        AuthnError,
      );
    }
  });
});

describe("clerkClaimsToSessionContext (pure mapper)", () => {
  test("falls back to accountId == userId, role owner, when no Organization claim", async () => {
    const { clerkClaimsToSessionContext } = await import("./clerk.ts");
    expect(
      clerkClaimsToSessionContext({ userId: "u1", sessionId: "s1" }),
    ).toEqual({ userId: "u1", accountId: "u1", role: "owner" });
  });

  test("honors a custom personalAccountRole default", async () => {
    const { clerkClaimsToSessionContext } = await import("./clerk.ts");
    expect(
      clerkClaimsToSessionContext({ userId: "u1", sessionId: "s1" }, "seat"),
    ).toEqual({ userId: "u1", accountId: "u1", role: "seat" });
  });

  test("maps an active Organization's admin role to kernel owner", async () => {
    const { clerkClaimsToSessionContext } = await import("./clerk.ts");
    expect(
      clerkClaimsToSessionContext({
        userId: "u1",
        sessionId: "s1",
        organizationId: "org_1",
        organizationRole: "admin",
      }),
    ).toEqual({ userId: "u1", accountId: "org_1", role: "owner" });
  });

  test("maps any non-admin Organization role to kernel seat", async () => {
    const { clerkClaimsToSessionContext } = await import("./clerk.ts");
    expect(
      clerkClaimsToSessionContext({
        userId: "u1",
        sessionId: "s1",
        organizationId: "org_1",
        organizationRole: "member",
      }),
    ).toEqual({ userId: "u1", accountId: "org_1", role: "seat" });
  });

  test("an Organization id with no role fails CLOSED to seat, never personalAccountRole (privilege-escalation guard)", async () => {
    const { clerkClaimsToSessionContext } = await import("./clerk.ts");
    // personalAccountRole passed as "owner" (the default) to prove the org branch does NOT fall
    // back to it — a missing o.rol must never grant owner-level rights on a shared org account.
    expect(
      clerkClaimsToSessionContext(
        { userId: "u1", sessionId: "s1", organizationId: "org_1" },
        "owner",
      ),
    ).toEqual({ userId: "u1", accountId: "org_1", role: "seat" });
  });
});

describe("createClerkSessionVerifier — composed driver", () => {
  test("verifySession resolves a SessionContext for a personal-account token", async () => {
    verifyTokenImpl = async () => PAYLOAD_PERSONAL;
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifier = createClerkSessionVerifier({ secretKey: "sk_test" });
    await expect(verifier.verifySession("tok")).resolves.toEqual({
      userId: "user_1",
      accountId: "user_1",
      role: "owner",
    });
  });

  test("verifySession resolves an org-active member session mapped to seat", async () => {
    verifyTokenImpl = async () => PAYLOAD_ORG_MEMBER;
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifier = createClerkSessionVerifier({ secretKey: "sk_test" });
    await expect(verifier.verifySession("tok")).resolves.toEqual({
      userId: "user_3",
      accountId: "org_2",
      role: "seat",
    });
  });

  test("verifySession rejects with AuthnError on an invalid token", async () => {
    verifyTokenImpl = async () => {
      throw new Error("bad sig");
    };
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifier = createClerkSessionVerifier({ secretKey: "sk_test" });
    await expect(verifier.verifySession("bad")).rejects.toThrow(AuthnError);
  });

  test("honors a custom personalAccountRole passed to the factory", async () => {
    verifyTokenImpl = async () => PAYLOAD_PERSONAL;
    const { createClerkSessionVerifier } = await import("./clerk.ts");
    const verifier = createClerkSessionVerifier({
      secretKey: "sk_test",
      personalAccountRole: "seat",
    });
    await expect(verifier.verifySession("tok")).resolves.toEqual({
      userId: "user_1",
      accountId: "user_1",
      role: "seat",
    });
  });
});
