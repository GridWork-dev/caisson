import { describe, expect, test } from "bun:test";

import { DEFAULT_REDACT_KEYS } from "./redact";
import { diffJson, diffLines } from "./diff";

describe("diffLines", () => {
  test("marks same / add / remove with source line numbers", () => {
    const out = diffLines("a\nb\nc", "a\nB\nc\nd");
    expect(out).toEqual([
      { op: "same", text: "a", beforeLine: 1, afterLine: 1 },
      { op: "remove", text: "b", beforeLine: 2 },
      { op: "add", text: "B", afterLine: 2 },
      { op: "same", text: "c", beforeLine: 3, afterLine: 3 },
      { op: "add", text: "d", afterLine: 4 },
    ]);
  });

  test("identical text is all 'same'", () => {
    const out = diffLines("x\ny", "x\ny");
    expect(out.every((l) => l.op === "same")).toBe(true);
  });
});

describe("diffJson", () => {
  test("reports added, removed, and changed leaves by path", () => {
    const before = { name: "acme", seats: 10, region: "us" };
    const after = { name: "acme", seats: 12, tier: "pro" };
    const changes = diffJson(before, after);
    expect(changes).toContainEqual({
      path: "$.seats",
      kind: "changed",
      before: 10,
      after: 12,
    });
    expect(changes).toContainEqual({
      path: "$.region",
      kind: "removed",
      before: "us",
    });
    expect(changes).toContainEqual({
      path: "$.tier",
      kind: "added",
      after: "pro",
    });
  });

  test("walks nested objects and arrays by path", () => {
    const changes = diffJson(
      { user: { roles: ["admin"] } },
      { user: { roles: ["admin", "billing"] } },
    );
    expect(changes).toEqual([
      { path: "$.user.roles[1]", kind: "added", after: "billing" },
    ]);
  });

  test("no change yields an empty diff", () => {
    expect(diffJson({ a: 1 }, { a: 1 })).toEqual([]);
  });

  test("reports a changed secret without returning either original value", async () => {
    const before = { apiKey: "sk-OLD", note: "one" };
    const after = { apiKey: "sk-NEW", note: "two" };
    const changes = await diffJson(before, after, DEFAULT_REDACT_KEYS);
    expect(changes).toContainEqual({
      path: "$.apiKey",
      kind: "changed",
      before: "[redacted]",
      after: "[redacted]",
    });
    expect(JSON.stringify(changes)).not.toContain("sk-OLD");
    expect(JSON.stringify(changes)).not.toContain("sk-NEW");
    // A non-secret key still diffs with real values.
    expect(changes).toContainEqual({
      path: "$.note",
      kind: "changed",
      before: "one",
      after: "two",
    });
  });

  test("a mixed-case caller redact set still masks", async () => {
    const changes = await diffJson(
      { apiKey: "sk-OLD" },
      { apiKey: "sk-NEW" },
      new Set(["apiKey"]),
    );
    expect(changes).toEqual([
      {
        path: "$.apiKey",
        kind: "changed",
        before: "[redacted]",
        after: "[redacted]",
      },
    ]);
  });

  test("compares inline masks and ignores equal masked objects in a different key order", async () => {
    const before = {
      password: { a: 1, b: 2 },
      log: ["password=synthetic-one"],
    };
    const after = { password: { b: 2, a: 1 }, log: ["password=synthetic-two"] };
    expect(await diffJson(before, after, DEFAULT_REDACT_KEYS)).toEqual([
      {
        path: "$.log[0]",
        kind: "changed",
        before: "password=[REDACTED]",
        after: "password=[REDACTED]",
      },
    ]);
  });
});

test("a path never shows a credential that stands in a property name", async () => {
  const url = `postgres://admin:${"Zq7canary99"}@db.example/app`;
  const changes = await diffJson(
    { [url]: { password: "hunter2", ms: 1 } },
    { [url]: { password: "open-sesame", ms: 2 } },
    DEFAULT_REDACT_KEYS,
  );
  expect(changes.map((change) => change.path)).toEqual([
    "$.postgres://admin:[REDACTED]@db.example/app.ms",
    "$.postgres://admin:[REDACTED]@db.example/app.password",
  ]);
});

describe("diffLines large-input cap", () => {
  test("past the cell cap it degrades to all-remove/all-add instead of hanging", () => {
    const big = Array.from({ length: 2_100 }, (_, i) => `line ${i}`).join("\n");
    const out = diffLines(big, `${big}\nextra`);
    // 2101 x 2102 cells > 4M -> naive fallback: every before line removed, every after line added.
    expect(out).toHaveLength(2_100 + 2_101);
    expect(out.every((l) => l.op !== "same")).toBe(true);
  });
});

test("masked comparisons distinguish undefined from null", async () => {
  expect(
    await diffJson(
      { apiKey: undefined },
      { apiKey: null },
      DEFAULT_REDACT_KEYS,
    ),
  ).toEqual([
    {
      path: "$.apiKey",
      kind: "changed",
      before: "[redacted]",
      after: "[redacted]",
    },
  ]);
});

test("masked object comparisons ignore an own toJSON hook", async () => {
  let calls = 0;
  const toJSON = () => {
    calls += 1;
    return "same serialized value";
  };

  const changes = await diffJson(
    { apiKey: { value: "synthetic-before", toJSON } },
    { apiKey: { value: "synthetic-after", toJSON } },
    DEFAULT_REDACT_KEYS,
  );

  expect(calls).toBe(0);
  expect(changes).toEqual([
    {
      path: "$.apiKey",
      kind: "changed",
      before: "[redacted]",
      after: "[redacted]",
    },
  ]);
});
