// Pack every published package and check the tarballs. Nothing is uploaded.
//
// `bun pm pack` resolves `workspace:*` ranges to real versions, which `npm publish` cannot do. The
// checks here catch what only shows up in a packed package: a range that was not resolved, a missing
// or unwanted file, and compiled imports that Node cannot load.
//
//   bun tooling/scripts/pack-packages.ts
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PackedManifest,
  checkPackageContents,
  extensionlessImports,
} from "./package-contents";

export interface Manifest extends PackedManifest {
  version: string;
  private?: boolean;
}

const ROOT = join(import.meta.dir, "..", "..");

export function publishable(): { dir: string; pkg: Manifest }[] {
  const found: { dir: string; pkg: Manifest }[] = [];
  for (const name of readdirSync(join(ROOT, "packages")).sort()) {
    const dir = join(ROOT, "packages", name);
    const path = join(dir, "package.json");
    if (!existsSync(path)) continue;
    const pkg = JSON.parse(readFileSync(path, "utf8")) as Manifest;
    if (pkg.private !== true) found.push({ dir, pkg });
  }
  return found;
}

/**
 * Pack one package and refuse a tarball whose manifest still carries a workspace range, that ships
 * test or tooling files, that lacks a file its entry points name, or whose compiled JavaScript
 * imports a relative path without a file extension. Returns the path of the tarball in `out`.
 */
export function pack(dir: string, pkg: Manifest, out: string): string {
  const before = new Set(readdirSync(out));
  execFileSync("bun", ["pm", "pack", "--destination", out, "--quiet"], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const tarball = readdirSync(out).find((f) => !before.has(f));
  if (tarball === undefined)
    throw new Error(`bun pm pack produced no tarball for ${pkg.name}`);
  const path = join(out, tarball);
  const packed = execFileSync("tar", ["-xOzf", path, "package/package.json"], {
    encoding: "utf8",
  });
  if (packed.includes('"workspace:')) {
    throw new Error(
      `${pkg.name}: packed package.json still has a workspace: range`,
    );
  }
  const entries = execFileSync("tar", ["-tzf", path], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "")
    .map((entry) => entry.replace(/^package\//, ""));
  checkPackageContents(pkg, entries);
  for (const entry of entries) {
    if (!entry.startsWith("dist/") || !entry.endsWith(".js")) continue;
    const bad = extensionlessImports(readFileSync(join(dir, entry), "utf8"));
    if (bad.length > 0) {
      throw new Error(
        `${pkg.name}: ${entry} imports ${bad[0]} without a file extension, which Node cannot load`,
      );
    }
  }
  return path;
}

if (import.meta.main) {
  const out = mkdtempSync(join(tmpdir(), "caisson-pack-"));
  const packages = publishable();
  if (packages.length === 0)
    throw new Error("no publishable packages found under packages/");
  for (const { dir, pkg } of packages) pack(dir, pkg, out);
  rmSync(out, { recursive: true, force: true });
  process.stdout.write(`packed and checked ${packages.length} packages\n`);
}
