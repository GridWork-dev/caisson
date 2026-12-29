import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_REDACT_KEYS,
  REDACTED,
  isRedactedKey,
  redactValue,
} from "./redact.ts";

describe("isRedactedKey", () => {
  test("matches case-insensitively", () => {
    expect(isRedactedKey("Authorization", DEFAULT_REDACT_KEYS)).toBe(true);
    expect(isRedactedKey("email", DEFAULT_REDACT_KEYS)).toBe(false);
  });

  test("normalizes compound credential names across camel, snake, and kebab case", () => {
    for (const key of [
      "access_token",
      "accessToken",
      "ACCESS-TOKEN",
      "refresh_token",
      "refreshToken",
      "session_token",
      "sessionToken",
      "client-secret",
    ]) {
      expect(isRedactedKey(key, DEFAULT_REDACT_KEYS)).toBe(true);
    }
  });

  test.each(["DBPassword", "APISecret", "IDToken", "AWSSecretAccessKey"])(
    "finds the credential word behind a capital abbreviation: %s",
    (key) => {
      expect(isRedactedKey(key, DEFAULT_REDACT_KEYS)).toBe(true);
    },
  );

  test("redacts credential-name segments inside display-only compound keys", () => {
    for (const key of [
      "serviceCredentials",
      "api_credentials",
      "someAccessToken",
      "setCookieHeader",
      "clientAssertionJwt",
    ]) {
      expect(isRedactedKey(key, DEFAULT_REDACT_KEYS)).toBe(true);
      expect(
        JSON.stringify(redactValue({ [key]: "hunter2" }, DEFAULT_REDACT_KEYS)),
      ).not.toContain("hunter2");
    }
    expect(isRedactedKey("monkey", DEFAULT_REDACT_KEYS)).toBe(false);
  });

  test.each([
    "credential",
    "credentials",
    "auth",
    "clientAssertion",
    "setCookie",
  ])("treats opaque values under %s as secret-bearing", (key) => {
    expect(isRedactedKey(key, DEFAULT_REDACT_KEYS)).toBe(true);
    expect(
      JSON.stringify(redactValue({ [key]: "hunter2" }, DEFAULT_REDACT_KEYS)),
    ).not.toContain("hunter2");
  });
});

describe("redactValue", () => {
  test("masks secret keys anywhere in the tree, leaves others intact", () => {
    const input = {
      id: "u1",
      token: "sk_live_secret",
      profile: { email: "a@b.co", password: "hunter2" },
      keys: [{ apiKey: "k1" }, { note: "ok" }],
    };
    expect(redactValue(input, DEFAULT_REDACT_KEYS)).toEqual({
      id: "u1",
      token: REDACTED,
      profile: { email: "a@b.co", password: REDACTED },
      keys: [{ apiKey: REDACTED }, { note: "ok" }],
    });
  });

  test("passes primitives and non-redacted structures through unchanged", () => {
    expect(redactValue(42, DEFAULT_REDACT_KEYS)).toBe(42);
    expect(redactValue([1, 2, 3], DEFAULT_REDACT_KEYS)).toEqual([1, 2, 3]);
    expect(redactValue(null, DEFAULT_REDACT_KEYS)).toBeNull();
  });

  test("a credential in a property name is scrubbed, and no field is lost", () => {
    const first = ["sk", "proj", "KEYNAME123456789012345"].join("-");
    const second = ["sk", "proj", "OTHER0123456789012345"].join("-");
    const url = `postgres://admin:${"Zq7canary99"}@db.example/app`;
    const input = {
      [second]: 2,
      [first]: 1,
      "[REDACTED] (2)": "a real name",
      nested: [{ [url]: { latencyMs: 12 } }],
      plain: "ok",
    };
    const out = redactValue(input, DEFAULT_REDACT_KEYS);
    expect(out).toEqual({
      "[REDACTED] (3)": 2,
      "[REDACTED]": 1,
      "[REDACTED] (2)": "a real name",
      nested: [
        { "postgres://admin:[REDACTED]@db.example/app": { latencyMs: 12 } },
      ],
      plain: "ok",
    });
    // The numbers do not depend on the order of the fields.
    expect(
      redactValue({ [first]: 1, [second]: 2 }, DEFAULT_REDACT_KEYS),
    ).toEqual(redactValue({ [second]: 2, [first]: 1 }, DEFAULT_REDACT_KEYS));
  });

  test("the name as it was decides whether the value is hidden", () => {
    // Scrubbed, neither name has the listed word any more.
    const out = redactValue(
      {
        "api_key=internal": "one",
        'note: "x" internal': "two",
        other: "three",
      },
      new Set(["internal"]),
    );
    expect(out).toEqual({
      "api_key=[REDACTED]": REDACTED,
      'note: "x" internal': REDACTED,
      other: "three",
    });
  });

  test("a field called __proto__ stays a field", () => {
    const out = redactValue(
      JSON.parse('{"__proto__":{"password":"hunter2"},"a":1}'),
      DEFAULT_REDACT_KEYS,
    );
    expect(JSON.stringify(out)).toBe(
      '{"__proto__":{"password":"[redacted]"},"a":1}',
    );
  });

  test("a custom key set redacts exactly those keys", () => {
    expect(redactValue({ ssn: "x", name: "y" }, new Set(["ssn"]))).toEqual({
      ssn: REDACTED,
      name: "y",
    });
  });

  test("scrubs credential spans nested under otherwise-benign keys", () => {
    expect(
      redactValue(
        {
          note: "rotate sk-proj-AAAABBBBCCCCDDDD before release",
          nested: ["auth_token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaa"],
        },
        DEFAULT_REDACT_KEYS,
      ),
    ).toEqual({
      note: "rotate [REDACTED] before release",
      nested: ["auth_token: [REDACTED]"],
    });
  });
});

describe("redact is node-free (server + browser + offline verifier share it)", () => {
  test("the module imports zero node: specifiers", () => {
    const src = readFileSync(new URL("./redact.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });
});
