// The reviewed list of a release (release.json): which versions, what changed, and the checksums of
// each packed file. Only packages in names.json may be on it. Nothing from npm is imported here,
// because the job that may publish installs nothing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type Size = "major" | "minor" | "patch";

export interface Release {
  name: string;
  version: string;
  /** The largest change since the version on npm. `major`: something breaks. */
  change: Size;
  /** What changed, in one line. */
  what: string;
  sha256: string;
  /** The checksum that npm shows for the file. */
  integrity: string;
}

export const LIST = new URL("./release.json", import.meta.url);
export const NAMES = new URL("./names.json", import.meta.url);

const FIELDS: Record<string, RegExp> = {
  version: /^\d+\.\d+\.\d+$/,
  change: /^(major|minor|patch)$/,
  // Plain characters only: this line is copied into other places.
  what: /^[ -_a-~]{10,300}$/,
  sha256: /^[0-9a-f]{64}$/,
  integrity: /^sha512-[A-Za-z0-9+/]{86}==$/,
};

export function readList(
  path: string | URL = LIST,
  names: string[] = JSON.parse(readFileSync(NAMES, "utf8")) as string[],
): Release[] {
  const data = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
  const list = Object.entries(data).map(([name, entry]) => {
    if (!names.includes(name))
      throw new Error(`release.json: ${name} is not in names.json`);
    for (const [field, form] of Object.entries(FIELDS))
      if (typeof entry[field] !== "string" || !form.test(entry[field]))
        throw new Error(`release.json: "${field}" of ${name} is not valid`);
    if (Object.keys(entry).length !== Object.keys(FIELDS).length)
      throw new Error(`release.json: ${name} has an unknown field`);
    return { name, ...entry } as Release;
  });
  if (list.length === 0) throw new Error("release.json names no package");
  return list;
}

export function fileName(name: string, version: string): string {
  return `${name.slice(1).replace("/", "-")}-${version}.tgz`;
}

export function checksums(file: string): { sha256: string; integrity: string } {
  const data = readFileSync(file);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
  };
}

function numbers(version: string): number[] {
  return version.split(/[-+]/)[0]!.split(".").map(Number);
}

/** Is version `a` above version `b`? `a` never is a pre-release: release.json allows none. */
export function isAbove(a: string, b: string): boolean {
  const [x, y] = [numbers(a), numbers(b)];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at < 0 ? b.includes("-") : x[at]! > y[at]!;
}

const ORDER: Size[] = ["patch", "minor", "major"];

export function largest(sizes: Size[]): Size {
  return ORDER[Math.max(0, ...sizes.map((size) => ORDER.indexOf(size)))]!;
}

/** Is the step from version `from` to `to` large enough for this change? */
export function isHonest(from: string, to: string, change: Size): boolean {
  const [x, y] = [numbers(from), numbers(to)];
  const step = x[0] !== y[0] ? "major" : x[1] !== y[1] ? "minor" : "patch";
  // Below 1.0.0 the second number is the one that says that something breaks.
  const needed = x[0] === 0 && change === "major" ? "minor" : change;
  return ORDER.indexOf(step) >= ORDER.indexOf(needed);
}

/** The sizes that a changelog names for the versions above `from`, up to `to`. */
export function sizesIn(changelog: string, from: string, to: string): Size[] {
  return changelog.split(/^## /m).flatMap((part) => {
    const version = /^\d+\.\d+\.\d+/.exec(part)?.[0];
    if (!version || !isAbove(version, from) || isAbove(version, to)) return [];
    // `Major Changes` and so on are the headings that changesets writes.
    if (/^### (Major Changes|BREAKING)/m.test(part)) return ["major"];
    if (/^### Minor Changes/m.test(part)) return ["minor"];
    return [];
  });
}
