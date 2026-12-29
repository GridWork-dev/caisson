// The source files embedded in the /demo page: each one is free of credential shapes and identical to
// the file it names. After a source change, run `bun tools/demo-excerpts/refresh.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEMO_EXCERPTS } from "../../apps/site/lib/demo-excerpts/manifest.ts";
import { detectSecretShape } from "./detect-shapes.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("demo-excerpts manifest", () => {
  test("has at least 2 entries", () => {
    expect(DEMO_EXCERPTS.length).toBeGreaterThanOrEqual(2);
    expect(DEMO_EXCERPTS.length).toBeLessThanOrEqual(3);
  });

  for (const entry of DEMO_EXCERPTS) {
    describe(entry.id, () => {
      test("passes the credential-shape scan", () => {
        expect(detectSecretShape(entry.content)).toBeUndefined();
      });

      test("is identical to its source file", () => {
        const real = readFileSync(join(REPO_ROOT, entry.sourcePath), "utf8");
        expect(entry.content).toBe(real);
      });
    });
  }
});
