import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmitSecurityError, writeBundle } from "./emitter.ts";

const header = "-----BEGIN PRIVATE KEY-----";
const footer = "-----END PRIVATE KEY-----";
const keyBody = "MIIfixture";
const password = "synthetic-password";

function withJsonBundle(
  value: unknown,
  check: (write: () => readonly string[], destination: string) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "caisson-emit-split-"));
  const path = "fixture.json";
  try {
    check(
      () =>
        writeBundle(root, {
          files: [{ path, content: JSON.stringify(value) }],
          warnings: [],
        }),
      join(root, path),
    );
  } finally {
    rmSync(root, { recursive: true });
  }
}

test.each([
  ["key lines", { key_lines: [header, keyBody, footer] }],
  ["key fields", { header, body: keyBody, footer }],
  [
    "notebook source",
    {
      cells: [
        { source: [`k = '''${header}\n`, `${keyBody}\n`, `${footer}'''`] },
      ],
    },
  ],
  ["password argument", { args: ["--password=", password] }],
  ["URL password", { parts: ["https://ada:", `${password}@x.test`] }],
  ["only the key delimiters", [header, footer]],
] as const)("refuses split credentials or delimiters in %s", (_name, value) => {
  withJsonBundle(value, (write, destination) => {
    expect(() => {
      try {
        write();
      } catch (error) {
        expect(String(error)).not.toContain(password);
        expect(String(error)).not.toContain(keyBody);
        throw error;
      }
    }).toThrow(EmitSecurityError);
    expect(existsSync(destination)).toBe(false);
  });
});

test.each([
  ["args", { args: ["--port", "8080", "--token-file", "/run/x"] }],
  ["hosts", { hosts: ["https://a.test:8080", "https://b.test:8081"] }],
  ["words", { tags: ["token", "password", "secret-free"] }],
  [
    "notebook source",
    { cells: [{ source: ["import os\n", "print(os.name)\n"] }] },
  ],
  ["counters", { a: ["x"], max_tokens: 4096 }],
] as const)("writes harmless JSON with %s", (_name, value) => {
  withJsonBundle(value, (write, destination) => {
    expect(write()).toEqual([destination]);
  });
});

test("scans a long JSON list of unmatched PEM headers promptly", () => {
  const headers = Array.from({ length: 20_000 }, () => header);
  withJsonBundle(headers, (write, destination) => {
    const start = performance.now();
    expect(write()).toEqual([destination]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
