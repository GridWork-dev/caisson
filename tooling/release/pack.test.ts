// The packing step in a made-up repository with one package. Nothing is asked at npm.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksums } from "./list";

const ROOT = mkdtempSync(join(tmpdir(), "release-pack-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

test("a changelog or README that calls the version not released stops the release", () => {
  const release = join(ROOT, "tooling", "release");
  const folder = join(ROOT, "packages", "a");
  cpSync(import.meta.dir, release, { recursive: true });
  cpSync(
    join(import.meta.dir, "../scripts"),
    join(ROOT, "tooling", "scripts"),
    { recursive: true },
  );
  mkdirSync(folder, { recursive: true });
  const name = "@caisson-sh/a";
  const version = "1.2.0";
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name, version }),
  );
  writeFileSync(join(release, "names.json"), JSON.stringify([name]));
  const review = (sums: object): void => {
    const what = "Something new in this version.";
    const entry = { version, change: "minor", what, ...sums };
    writeFileSync(
      join(release, "release.json"),
      JSON.stringify({ [name]: entry }),
    );
  };
  let runs = 0;
  const pack = (heading: string, status: string) => {
    writeFileSync(
      join(folder, "CHANGELOG.md"),
      `# A\n\n${heading}\n\n- New.\n\n## 1.1.0\n`,
    );
    writeFileSync(
      join(folder, "README.md"),
      `# A\n\nVersion 1.2.0, ${status}\n`,
    );
    const out = join(ROOT, `out-${(runs += 1)}`);
    const { exitCode, stdout, stderr } = Bun.spawnSync([
      process.execPath,
      join(release, "pack.ts"),
      out,
    ]);
    return { exitCode, said: `${stdout}${stderr}`, out };
  };

  // Right about the version: only the checksums decide.
  review({ sha256: "0".repeat(64), integrity: `sha512-${"A".repeat(86)}==` });
  const right = pack("## 1.2.0", "as on npm.");
  expect(right.said).toContain("NOT THE REVIEWED FILE");
  review(checksums(join(right.out, "caisson-sh-a-1.2.0.tgz")));
  const again = pack("## 1.2.0", "as on npm.");
  expect(again.said).toContain("same as reviewed");
  expect(again.exitCode).toBe(0);

  for (const heading of ["## 1.2.0 (not released yet)", "## 1.2.01", "1.2.0"]) {
    const wrong = pack(heading, "as on npm.");
    expect(wrong.exitCode).toBe(1);
    expect(wrong.said).toContain(
      'its CHANGELOG.md needs the heading "## 1.2.0"',
    );
  }
  const wrong = pack("## 1.2.0", "not released\nyet. npm has 1.1.0.");
  expect(wrong.exitCode).toBe(1);
  expect(wrong.said).toContain('its README.md still says "not released yet"');
}, 60_000);
