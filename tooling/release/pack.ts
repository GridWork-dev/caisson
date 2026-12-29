// Pack the packages in release.json into FOLDER and compare each file with its reviewed checksums.
// The packages must be built, and FOLDER must be new. Nothing is uploaded.
//
//   bun tooling/release/pack.ts FOLDER                   check, as the release does
//   bun tooling/release/pack.ts FOLDER --write           write release.json: all of names.json that
//                                                        have a version which npm does not have
//   bun tooling/release/pack.ts FOLDER --write NAME...   write release.json: exactly these packages
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pack, publishable } from "../scripts/pack-packages";
import {
  LIST,
  NAMES,
  type Release,
  checksums,
  fileName,
  readList,
} from "./list";
import { askNpm, versionPage } from "./npm";

type Packed = Pick<Release, "version" | "sha256" | "integrity">;

const [argument, mode, ...names] = process.argv.slice(2);
if (argument === undefined || (mode !== undefined && mode !== "--write"))
  throw new Error("usage: pack.ts FOLDER [--write [NAME...]]");
const folder = resolve(argument);
mkdirSync(folder); // fails if it is there already: old files must not get into a release

const all = new Map(publishable().map((found) => [found.pkg.name, found]));

function packOne(name: string): Packed {
  const found = all.get(name);
  if (found === undefined) throw new Error(`there is no package ${name}`);
  // A packed file records the rights of each file, and those depend on the machine's umask.
  const files = readdirSync(found.dir).filter(
    (file) => file !== "node_modules",
  );
  execFileSync("chmod", ["-R", "u=rwX,go=rX", ...files], { cwd: found.dir });
  const path = pack(found.dir, found.pkg, folder);
  const { version } = found.pkg;
  // What is on npm stays there for ever, so both pages have to be right about this version.
  const read = (file: string): string =>
    execFileSync("tar", ["-xOzf", path, `package/${file}`], {
      encoding: "utf8",
    });
  const heading = read("CHANGELOG.md")
    .split(/\r?\n/)
    .find((line) => line.startsWith("## ") && line.split(" ")[1] === version);
  if (heading === undefined || /not released/i.test(heading))
    throw new Error(
      `${name}: its CHANGELOG.md needs the heading "## ${version}". It has ${heading ?? "none for this version"}.`,
    );
  if (/not\s+released\s+yet/i.test(read("README.md")))
    throw new Error(`${name}: its README.md still says "not released yet".`);
  const sums = checksums(path);
  renameSync(path, join(folder, fileName(name, version)));
  return { version, ...sums };
}

if (mode === "--write") {
  const before = JSON.parse(readFileSync(LIST, "utf8")) as Record<
    string,
    Partial<Release>
  >;
  const allowed = JSON.parse(readFileSync(NAMES, "utf8")) as string[];
  const list: Record<string, unknown> = {};
  for (const name of (names.length > 0 ? names : allowed).sort()) {
    const { version, sha256, integrity } = packOne(name);
    const there = (await askNpm(versionPage(name, version))) as
      | { dist: { integrity: string } }
      | undefined;
    if (there && there.dist.integrity !== integrity) {
      process.stdout.write(
        `LEFT OUT: ${name} has changed, but ${version} is on npm already. It needs a new version.\n`,
      );
      continue;
    }
    if (there && names.length === 0) continue;
    const old = before[name]?.version === version ? before[name] : {};
    const { change = "", what = "" } = old;
    list[name] = { version, change, what, sha256, integrity };
    if (what === "")
      process.stdout.write(
        `Say in release.json for ${name} what changed ("what"), and how much: major, minor or patch ("change").\n`,
      );
  }
  writeFileSync(LIST, `${JSON.stringify(list, null, 2)}\n`);
  process.stdout.write(`release.json: ${Object.keys(list).length} packages\n`);
} else {
  let wrong = 0;
  for (const reviewed of readList()) {
    const packed = packOne(reviewed.name);
    const same =
      packed.version === reviewed.version &&
      packed.sha256 === reviewed.sha256 &&
      packed.integrity === reviewed.integrity;
    if (!same) wrong += 1;
    process.stdout.write(
      `${same ? "same as reviewed" : "NOT THE REVIEWED FILE"}: ${reviewed.name}@${packed.version} ${packed.sha256}\n`,
    );
  }
  if (wrong > 0) {
    process.stdout.write(
      `${wrong} files differ from release.json. Write the list again and have it reviewed.\n`,
    );
    process.exit(1);
  }
}
