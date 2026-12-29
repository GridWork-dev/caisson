// npx-bin publish smoke. The published `create-caisson` bin (`./dist/cli.js`) must
// carry the node shebang and reach the help path under Node. Asserts against the
// BUILT output; guarded by `skipIf` so it never flakes on turbo build/test ordering (the build task
// has no `dependsOn`, so `dist/` may be absent when this runs concurrently) — it executes after any
// `bun run build`/`turbo build` and in the publish path. The dist-not-src / bin→dist publish contract
// is locked unconditionally in tooling/standards-gate/src/publish-config.test.ts.
//
// Also asserts at the PACK LAYER: the generation-plan tests read the SOURCE template tree directly
// and would stay green even if the packed tarball silently dropped a runtime asset. The real
// regression only shows up in what `bun pm pack` actually ships, so it is asserted here.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)); // packages/cli/scripts
const PKG_ROOT = join(HERE, "..");
const CLI_DIST = join(HERE, "..", "dist", "cli.js");
const built = existsSync(CLI_DIST);

// Under turbo, PATH is fronted by a bun-node shim dir whose `node` ignores `--check` and EXECUTES
// the script (the CLI then exits 1 on missing args). Resolve the REAL node past any shim — the
// whole point of this smoke is what genuine node does with the published artifact.
function realNode(): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir.includes("bun-node") || dir === "") continue;
    const candidate = join(dir, "node");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
const nodeBin = realNode();

describe("create-caisson npx bin smoke", () => {
  test("the real packed archive preserves both project ignore templates", () => {
    const scratch = mkdtempSync(join(tmpdir(), "caisson-pack-"));
    try {
      const archive = join(scratch, "cli.tgz");
      execFileSync(process.execPath, ["pm", "pack", "--filename", archive], {
        cwd: PKG_ROOT,
        stdio: "pipe",
      });
      const files = execFileSync("tar", ["-tzf", archive], {
        encoding: "utf8",
      }).split("\n");
      expect(files).toContain("package/templates/base/_gitignore");
      expect(files).toContain("package/templates/framework/next/_gitignore");
      execFileSync("git", ["init", "--quiet"], { cwd: scratch, stdio: "pipe" });
      for (const template of ["base", "framework/next"]) {
        const ignore = execFileSync(
          "tar",
          ["-xOf", archive, `package/templates/${template}/_gitignore`],
          {
            encoding: "utf8",
          },
        );
        writeFileSync(join(scratch, ".gitignore"), ignore);
        const secrets = [
          ".env",
          ".env.local",
          ".envrc",
          "nested/.env.production",
          "server.pem",
          "private.key",
          ".npmrc",
          ".dev.vars",
        ];
        if (template === "framework/next") secrets.push("tsconfig.tsbuildinfo");
        const ignored = execFileSync(
          "git",
          [
            "check-ignore",
            "--",
            ...secrets,
            ".env.example",
            "nested/.env.example",
          ],
          {
            cwd: scratch,
            encoding: "utf8",
          },
        )
          .trim()
          .split("\n");
        expect(ignored).toEqual(secrets);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test.skipIf(!built)("dist/cli.js carries the node shebang on line 1", () => {
    const line1 = readFileSync(CLI_DIST, "utf8").split("\n")[0];
    expect(line1).toBe("#!/usr/bin/env node");
  });

  test.skipIf(!built || nodeBin === null)(
    "dist/cli.js is valid ESM that node can load (node --check)",
    () => {
      // Throws (non-zero exit) if node cannot parse the file.
      expect(() =>
        execFileSync(nodeBin as string, ["--check", CLI_DIST], {
          stdio: "pipe",
        }),
      ).not.toThrow();
    },
  );

  test.skipIf(!built || nodeBin === null)(
    "compiled create-caisson starts under Node and prints help",
    () => {
      const output = execFileSync(nodeBin as string, [CLI_DIST, "--help"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(output).toContain("Usage:");
    },
  );

  test.skipIf(!built)(
    "the packed tarball ships the base template + bundled catalog, and no registry .npmrc",
    () => {
      const output = execFileSync("bun", ["pm", "pack", "--dry-run"], {
        cwd: PKG_ROOT,
        encoding: "utf8",
      });
      const packedPaths = output
        .split("\n")
        .filter((line) => line.startsWith("packed "))
        .map((line) => line.replace(/^packed\s+\S+\s+/, ""));
      expect(packedPaths).toContain("templates/base/package.json");
      expect(packedPaths).toContain("registry-index.json");
      // Modules install from public npm, so no registry-scope npmrc ships in any form.
      expect(packedPaths.some((p) => /(^|\/)\.?npmrc$/.test(p))).toBe(false);
    },
  );
});
