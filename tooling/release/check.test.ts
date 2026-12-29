// What decides whether a release may start: the commit, its runs, the approval, the stop switch, the
// version numbers, the list and the workflow file. GitHub and npm are made up, on 127.0.0.1.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "./check";
import { isAbove, isHonest, readList, sizesIn } from "./list";

const TMP = mkdtempSync(join(tmpdir(), "release-check-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const A = "@caisson-sh/a";
const MAIN = "a".repeat(40);
const READ = "b".repeat(40);
const OTHER = "c".repeat(40);
const OWNER = 1;

const run = (run_number: number, conclusion: string | null): object => ({
  run_number,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
});
const comment = (id: number, body: string): object => ({ user: { id }, body });
const approval = (id: string): string =>
  `Read by another maker.\r\nApproved for release: ${id}\r\nNo findings.`;

const SWITCH = "actions/workflows/release.yml";
const runsOf = (name: string): string =>
  `actions/workflows/${name}.yml/runs?branch=main&head_sha=${MAIN}&per_page=100`;
const PULLS = `commits/${MAIN}/pulls`;
const pull = {
  number: 7,
  merged_at: "2026-12-29T00:00:00Z",
  merge_commit_sha: MAIN,
  base: { ref: "main" },
};
const comments = (page: number): string =>
  `issues/7/comments?per_page=100&page=${page}`;
const COMMENTS = comments(1);

/** Ask `check` about a commit for which everything is right, except for what a case changes. */
async function ask(
  pages: Record<string, unknown> = {},
  changes: Partial<Parameters<typeof check>[0]> = {},
  files: Record<string, string> = {},
): Promise<string> {
  const answers: Record<string, unknown> = {
    [`repos/o/r/${SWITCH}`]: { state: "active" },
    [`repos/o/r/compare/${MAIN}...main`]: { status: "identical" },
    [`repos/o/r/${runsOf("ci")}`]: { workflow_runs: [run(1, "success")] },
    [`repos/o/r/${runsOf("security")}`]: { workflow_runs: [run(1, "success")] },
    [`repos/o/r/${PULLS}`]: [pull],
    [`repos/o/r/${COMMENTS}`]: [comment(OWNER, approval(READ))],
    [`repos/o/r/git/commits/${MAIN}`]: { tree: { sha: "files" } },
    [`repos/o/r/git/commits/${READ}`]: { tree: { sha: "files" } },
    [`repos/o/r/git/commits/${OTHER}`]: { tree: { sha: "other files" } },
    [A]: { versions: { "0.1.0": {}, "0.2.3": {}, "0.0.9": {} } },
  };
  for (const [page, answer] of Object.entries(pages))
    answers[page === A ? page : `repos/o/r/${page}`] = answer;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ url }) => {
      const { pathname, search } = new URL(url);
      const answer = answers[decodeURIComponent(pathname).slice(1) + search];
      if (typeof answer === "number")
        return new Response("", { status: answer });
      if (answer === undefined) return new Response("{}", { status: 404 });
      return Response.json(answer);
    },
  });
  const root = mkdtempSync(join(TMP, "root-"));
  mkdirSync(join(root, ".changeset"));
  mkdirSync(join(root, "packages", "a"), { recursive: true });
  const all = { "packages/a/CHANGELOG.md": "## 0.3.0\n\n- New.\n", ...files };
  for (const [file, text] of Object.entries(all))
    writeFileSync(join(root, file), text);
  const said: string[] = [];
  const url = `http://127.0.0.1:${server.port}`;
  try {
    await check({
      github: { api: url, repository: "o/r", token: "t" },
      commit: MAIN,
      sha: MAIN,
      ref: "refs/heads/main",
      ownerId: OWNER,
      list: [entry("0.3.0", "minor")],
      registry: url,
      root,
      say: (line) => said.push(line),
      ...changes,
    });
    return said.join("\n");
  } catch (error) {
    return `STOPPED: ${(error as Error).message}`;
  } finally {
    await server.stop(true);
  }
}

const good = {
  what: "Something new in this version.",
  sha256: "a".repeat(64),
  integrity: `sha512-${"A".repeat(86)}==`,
};
function entry(
  version: string,
  change: "major" | "minor" | "patch",
): ReturnType<typeof readList>[number] {
  return { name: A, version, change, ...good };
}

describe("check", () => {
  test("lets a commit through for which everything is right", async () => {
    const said = await ask();
    expect(said).toContain(`Pull request 7: a reader approved ${READ}.`);
    expect(said).toContain(`${A}: 0.2.3 to 0.3.0, minor`);
    // A main that has moved on, and an approval on the second page of comments.
    const many = Array.from({ length: 100 }, () => comment(2, "Hello"));
    const later = await ask({
      [`compare/${MAIN}...main`]: { status: "ahead" },
      [COMMENTS]: many,
      [comments(2)]: [comment(OWNER, approval(READ))],
    });
    expect(later).not.toContain("STOPPED");
  });

  test("the stop switch: only `active` lets a release start", async () => {
    for (const answer of [{ state: "disabled_manually" }, {}, undefined])
      expect(await ask({ [SWITCH]: answer })).toContain("is switched off");
    expect(await ask({ [SWITCH]: 500 })).toContain("could not be read");
  });

  test("only the given commit, on main and from main", async () => {
    const sha = OTHER;
    expect(await ask({}, { sha })).toContain("not on the approved");
    expect(await ask({}, { commit: "main" })).toContain("full id");
    const ref = "refs/heads/open/x";
    expect(await ask({}, { ref })).toContain("from main only");
    for (const status of ["behind", "diverged"])
      expect(await ask({ [`compare/${MAIN}...main`]: { status } })).toContain(
        "is not on main",
      );
  });

  test("`ci` and `security` are finished and green on this commit", async () => {
    for (const name of ["ci", "security"])
      for (const workflow_runs of [
        [],
        [run(1, "failure")],
        [run(1, "cancelled")],
        [run(1, "skipped")],
        [run(1, null)],
        [run(1, "success"), run(2, "failure")],
        [run(2, "success"), run(1, null)],
      ])
        expect(await ask({ [runsOf(name)]: { workflow_runs } })).toContain(
          `"${name}" is not finished and green`,
        );
    const workflow_runs = [run(1, "failure"), run(2, "success")];
    expect(await ask({ [runsOf("ci")]: { workflow_runs } })).toContain(
      '"ci" is green',
    );
  });

  test("a merged pull request brought the commit", async () => {
    for (const pulls of [
      [],
      [{ ...pull, merged_at: null }],
      [{ ...pull, merge_commit_sha: OTHER }],
      [{ ...pull, base: { ref: "open/x" } }],
    ])
      expect(await ask({ [PULLS]: pulls })).toContain("No merged pull request");
  });

  test("a reader approved the same files, with the owner's login", async () => {
    for (const body of [
      "Looks good.",
      `Approved for release: ${READ.slice(1)}`,
      `Not yet: Approved for release: ${READ}`,
    ])
      expect(await ask({ [COMMENTS]: [comment(OWNER, body)] })).toContain(
        "has no approval by a reader",
      );
    const stranger = [comment(2, approval(READ))];
    expect(await ask({ [COMMENTS]: stranger })).toContain("has no approval");
    const old = [comment(OWNER, approval(OTHER))];
    expect(await ask({ [COMMENTS]: old })).toContain("read other files");
    const gone = [comment(OWNER, approval("d".repeat(40)))];
    expect(await ask({ [COMMENTS]: gone })).toContain("read other files");
  });

  test("a version step is as large as the largest change that is named", async () => {
    const small = await ask({}, { list: [entry("0.2.4", "major")] });
    expect(small).toContain("0.2.3 to 0.2.4 is too small a step for a major");
    // The list says `minor`, but the changelog says more.
    const text = "## 0.3.0\n\n### Major Changes\n\n- Gone.\n";
    const versions = { "1.0.0": {} };
    const hidden = await ask(
      { [A]: { versions } },
      { list: [entry("1.1.0", "minor")] },
      { "packages/a/CHANGELOG.md": text.replace("0.3.0", "1.1.0") },
    );
    expect(hidden).toContain("1.0.0 to 1.1.0 is too small a step for a major");
    // The same heading in an old part does not count.
    const old = `## 0.3.0\n\n- New.\n\n${text.replace("0.3.0", "0.2.3")}`;
    const files = { "packages/a/CHANGELOG.md": old };
    expect(await ask({}, {}, files)).toContain("0.2.3 to 0.3.0, minor");
  });

  test("a changeset that waits stops its package", async () => {
    const waiting = (name: string): Record<string, string> => ({
      ".changeset/x.md": `---\n"${name}": patch\n---\n\nText about "${A}".\n`,
    });
    expect(await ask({}, {}, waiting(A))).toContain("not in its version yet");
    expect(await ask({}, {}, waiting(`${A}b`))).not.toContain("STOPPED");
  });

  test("a package or version that npm cannot compare stops", async () => {
    expect(await ask({ [A]: undefined })).toContain("npm does not know");
    const versions = { "0.3.0": {}, "0.4.0": {} };
    expect(await ask({ [A]: { versions } })).toContain("no version below");
  });
});

describe("the list", () => {
  test("isAbove compares numbers, not letters", () => {
    expect(isAbove("0.10.0", "0.9.9")).toBe(true);
    expect(isAbove("1.2.3", "1.2.3")).toBe(false);
    expect(isAbove("1.2.3", "2.0.0")).toBe(false);
    expect(isAbove("1.2.3", "1.2.3-beta.1")).toBe(true);
  });

  test("isHonest: below 1.0.0 the second number says that something breaks", () => {
    expect(isHonest("0.2.3", "0.3.0", "major")).toBe(true);
    expect(isHonest("0.2.3", "0.2.4", "major")).toBe(false);
    expect(isHonest("0.2.3", "0.2.4", "minor")).toBe(false);
    expect(isHonest("0.2.3", "0.2.4", "patch")).toBe(true);
    expect(isHonest("1.2.3", "1.3.0", "major")).toBe(false);
    expect(isHonest("1.2.3", "2.0.0", "major")).toBe(true);
    expect(isHonest("1.2.3", "1.3.0", "minor")).toBe(true);
  });

  test("sizesIn reads only the versions in between", () => {
    const part = (v: string, title: string): string =>
      `## ${v}\n### ${title}\n`;
    const text = [
      "# Changelog\n",
      part("0.4.0", "Major Changes"),
      part("0.3.0", "BREAKING"),
      part("0.2.5", "Minor Changes"),
      part("0.2.4", "Patch Changes"),
      part("0.2.3", "Major Changes"),
    ].join("");
    expect(sizesIn(text, "0.2.3", "0.3.0")).toEqual(["major", "minor"]);
    expect(sizesIn(text, "0.2.3", "0.2.5")).toEqual(["minor"]);
  });

  test("the committed list and names are valid", () => {
    expect(readList().length).toBeGreaterThan(0);
  });

  test("a wrong entry is an error", () => {
    const path = join(TMP, "list.json");
    const right = { version: "1.0.0", change: "minor", ...good };
    const read = (data: object): (() => unknown) => {
      writeFileSync(path, JSON.stringify(data));
      return () => readList(path, [A]);
    };
    expect(read({ [A]: right })).not.toThrow();
    expect(read({ "@caisson-sh/b": right })).toThrow("not in names.json");
    expect(read({})).toThrow("names no package");
    expect(read({ [A]: { ...right, tag: "next" } })).toThrow("unknown field");
    for (const wrong of [
      { version: "1.0.0-beta.1" },
      { change: "" },
      { what: "" },
      { what: "Two lines,\none too many" },
      { sha256: "x" },
      { integrity: "sha512-x" },
    ])
      expect(read({ [A]: { ...right, ...wrong } })).toThrow("is not valid");
  });
});

describe("the workflow", () => {
  const path = join(import.meta.dir, "../../.github/workflows/release.yml");
  const text = readFileSync(path, "utf8");
  interface Job {
    needs?: string;
    environment?: string;
    permissions: object;
    steps: { name?: string; uses?: string; run?: string; with?: object }[];
  }
  const workflow = Bun.YAML.parse(text) as {
    on: Record<string, unknown>;
    permissions: object;
    jobs: Record<string, Job>;
  };

  test("only `publish` may publish, in its environment, after all others", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.permissions).toEqual({});
    const { check, pack, publish, install, ...others } = workflow.jobs;
    expect(others).toEqual({});
    expect(check!.permissions).toEqual({
      actions: "read",
      contents: "read",
      "pull-requests": "read",
    });
    expect(pack!.permissions).toEqual({ contents: "read" });
    expect(publish!.permissions).toEqual({ "id-token": "write" });
    expect(install!.permissions).toEqual({});
    expect(publish!.environment).toBe("npm");
    expect([pack!.needs, publish!.needs]).toEqual(["check", "pack"]);
  });

  test("no secret, no cache, and every action by its full commit", () => {
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("actions/cache");
    for (const { steps } of Object.values(workflow.jobs))
      for (const step of steps)
        if (step.uses)
          expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
    // Only GitHub's own actions run next to the right to publish, and nothing is installed there.
    const { steps } = workflow.jobs.publish!;
    for (const { uses, run: line } of steps) {
      if (uses) expect(uses).toStartWith("actions/");
      expect(line ?? "").not.toMatch(/npx|(npm|bun) (install|add|ci|run)/);
    }
  });

  // The workflow runs on Linux. The sha256sum of macOS has no --strict.
  const onLinux = test.skipIf(process.platform !== "linux");
  onLinux(
    "the files are compared by SHA-256 before the step that publishes",
    () => {
      const { steps } = workflow.jobs.publish!;
      const at = steps.findIndex(({ name }) => name?.includes("(SHA-256)"));
      expect(steps[at + 1]!.name).toBe("publish");
      const folder = mkdtempSync(join(TMP, "sums-"));
      const release = join(folder, "work", "tooling", "release");
      mkdirSync(release, { recursive: true });
      mkdirSync(join(folder, "packages"));
      const file = join(folder, "packages", "caisson-sh-a-1.0.0.tgz");
      writeFileSync(file, "right");
      const sha256 = new Bun.CryptoHasher("sha256")
        .update("right")
        .digest("hex");
      const compare = (list: string): number => {
        writeFileSync(join(release, "release.json"), list);
        return Bun.spawnSync(
          ["bash", "-eo", "pipefail", "-c", steps[at]!.run!],
          {
            cwd: join(folder, "work"),
            env: { PATH: process.env.PATH, RUNNER_TEMP: folder },
          },
        ).exitCode;
      };
      const list = JSON.stringify({ [A]: { version: "1.0.0", sha256 } });
      expect(compare(list)).toBe(0);
      expect(compare(list.replace("1.0.0", "1.0.1"))).not.toBe(0);
      expect(compare("{}")).not.toBe(0);
      expect(compare("not a list")).not.toBe(0);
      writeFileSync(file, "wrong");
      expect(compare(list)).not.toBe(0);
    },
  );
});
