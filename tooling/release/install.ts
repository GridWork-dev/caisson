// Install the released packages the way a stranger does: from the registry, in an empty folder, once
// with npm and once with Bun. Install scripts are not run. release.json says which versions.
//
//   node tooling/release/install.ts
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Release, readList } from "./list.ts";

const COMMANDS = {
  npm: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
  bun: ["add", "--ignore-scripts", "--exact"],
};

/** Install all of `list` and return what is in the folder instead, one line for each wrong package. */
export function install(tool: "npm" | "bun", list: Release[]): string[] {
  const folder = mkdtempSync(join(tmpdir(), `release-${tool}-`));
  try {
    writeFileSync(join(folder, "package.json"), '{ "private": true }\n');
    const wanted = list.map(({ name, version }) => `${name}@${version}`);
    execFileSync(tool, [...COMMANDS[tool], ...wanted], {
      cwd: folder,
      stdio: ["ignore", "ignore", "pipe"], // an error shows what it said
      timeout: 5 * 60_000,
    });
    return list.flatMap(({ name, version }) => {
      const path = join(folder, "node_modules", name, "package.json");
      const found = JSON.parse(readFileSync(path, "utf8")) as {
        version: string;
      };
      return found.version === version ? [] : [`${name}: ${found.version}`];
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const list = readList();
  for (const tool of ["npm", "bun"] as const) {
    // The pages that installers read can be five minutes old, so a failed install is tried again.
    for (let left = 2; ; left -= 1) {
      try {
        const wrong = install(tool, list);
        if (wrong.length > 0) throw new Error(`wrong: ${wrong.join(", ")}`);
        break;
      } catch (error) {
        if (left === 0) throw error;
        process.stdout.write(`${tool}: ${String(error)}\nTrying again.\n`);
        await sleep(5 * 60_000);
      }
    }
    process.stdout.write(`${tool} installed all ${list.length} packages\n`);
  }
}
