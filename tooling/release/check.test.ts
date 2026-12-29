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
const approval = (id: string, reader = "Codex"): string =>
  `Read by another maker.\r\nApproved for release: ${id}, read by ${reader}\r\nNo findings.`;
const written = (name: string, message = "feat: x"): object => ({
  commit: { author: { name }, message },
});

const SWITCH = "actions/workflows/release.yml";
const runsOf = (name: string): string =>
  `actions/workflows/${name}.yml/runs?branch=main&event=push&head_sha=${MAIN}&per_page=100`;
const runs = (...workflow_runs: object[]): object => ({
  total_count: workflow_runs.length,
  workflow_runs,
});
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
const commits = (page: number): string =>
  `pulls/7/commits?per_page=100&page=${page}`;
const CLAUDE =
  "feat: x\n\nText.\n\nCo-Authored-By: Claude Opus 5.6 <noreply@example.com>";

/** Ask `check` about a commit for which everything is right, except for what a case changes. */
async function ask(
  pages: Record<string, unknown> = {},
  changes: Partial<Parameters<typeof check>[0]> = {},
  files: Record<string, string> = {},
): Promise<string> {
  const answers: Record<string, unknown> = {
    [`repos/o/r/${SWITCH}`]: { state: "active" },
    [`repos/o/r/compare/${MAIN}...main`]: { status: "identical" },
    [`repos/o/r/${runsOf("ci")}`]: runs(run(1, "success")),
    [`repos/o/r/${runsOf("security")}`]: runs(run(1, "success")),
    [`repos/o/r/${PULLS}`]: [pull],
    [`repos/o/r/${COMMENTS}`]: [comment(OWNER, approval(READ))],
    [`repos/o/r/${commits(1)}`]: [written("Ada Example", CLAUDE)],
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
      attempt: "3",
      say: (line) => said.push(line),
      handOn: (text) => said.push(text),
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
    expect(said).toContain(`Pull request 7 says that Codex read ${READ}.`);
    expect(said).toContain(`${A}: 0.2.3 to 0.3.0, minor`);
    // What the job that publishes gets to know.
    const [, time] = /^attempt=3\ntime=(\d+)\n$/m.exec(said) ?? [];
    expect(Math.abs(Date.now() - Number(time))).toBeLessThan(30_000);
    // An approval on the second page of comments.
    const many = Array.from({ length: 100 }, () => comment(2, "Hello"));
    const later = await ask({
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

  test("only the given commit, the newest on main and from main", async () => {
    const sha = OTHER;
    expect(await ask({}, { sha })).toContain("not on the approved");
    expect(await ask({}, { commit: "main" })).toContain("full id");
    const ref = "refs/heads/open/x";
    expect(await ask({}, { ref })).toContain("from main only");
    // `ahead`: it is on main, but main has moved on.
    for (const status of ["ahead", "behind", "diverged"])
      expect(await ask({ [`compare/${MAIN}...main`]: { status } })).toContain(
        "is not the newest commit on main",
      );
  });

  test("`ci` and `security` are finished and green on this commit", async () => {
    for (const name of ["ci", "security"])
      for (const some of [
        [],
        [run(1, "failure")],
        [run(1, "cancelled")],
        [run(1, "skipped")],
        [run(1, null)],
        [run(1, "success"), run(2, "failure")],
        [run(2, "success"), run(1, null)],
      ])
        expect(await ask({ [runsOf(name)]: runs(...some) })).toContain(
          `"${name}" is not finished and green`,
        );
    const again = runs(run(1, "failure"), run(2, "success"));
    expect(await ask({ [runsOf("ci")]: again })).toContain('"ci" is green');
    // Not all of them fit on the page.
    const many = { ...runs(run(2, "success")), total_count: 101 };
    expect(await ask({ [runsOf("ci")]: many })).toContain("too many runs");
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
      `Approved for release: ${READ.slice(1)}, read by Codex`,
      `Not yet: Approved for release: ${READ}, read by Codex`,
      // Without a name, or with the words of the instruction.
      `Approved for release: ${READ}`,
      `Approved for release: ${READ}, read by <name>`,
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

  test("whoever wrote a part of the pull request is no outside reader", async () => {
    const by = (reader: string, ...authors: object[]): Promise<string> =>
      ask({
        [COMMENTS]: [comment(OWNER, approval(READ, reader))],
        ...(authors.length > 0 && { [commits(1)]: authors }),
      });
    for (const reader of ["Claude", "claude", "Claude Sonnet", "Ada", "Opus"])
      expect(await by(reader)).toContain(`${reader} wrote a part of`);
    expect(await by("Grace Example")).toContain("wrote a part of");
    expect(await by("Grace Other")).toContain("says that Grace Other read");
    const codex = written("Ada", "fix: y\n\nco-authored-by: Codex <x@y.z>");
    expect(await by("Codex", written("Ada"), codex)).toContain("wrote a part");
    const indented = written(
      "Ada",
      "fix: y\n\n  Co-Authored-By: Codex <x@y.z>",
    );
    expect(await by("Codex", indented)).toContain("wrote a part");
    // A second reader who is from outside is enough.
    const both = `${approval(READ, "Claude")}\n${approval(READ, "Gemini")}`;
    expect(await ask({ [COMMENTS]: [comment(OWNER, both)] })).toContain(
      "says that Gemini read",
    );
    // The second page counts too, and GitHub shows no more than 250 commits.
    const page = Array.from({ length: 100 }, () => written("Ada"));
    const more = { [commits(1)]: page, [commits(2)]: [codex] };
    expect(await ask(more)).toContain("Codex wrote a part");
    const all = { ...more, [commits(2)]: page, [commits(3)]: page.slice(50) };
    expect(await ask(all)).toContain("does not show all commits");
    expect(await ask({ [commits(1)]: [] })).toContain("not show all commits");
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
    // A pre-release on npm is not what users have.
    const early = { versions: { "0.2.3": {}, "0.3.0-rc.1": {} } };
    const major = { list: [entry("0.3.0", "major")] };
    expect(await ask({ [A]: early }, major)).toContain("0.2.3 to 0.3.0, major");
  });

  test("a changeset that waits stops its package", async () => {
    const waiting = (name: string): Record<string, string> => ({
      ".changeset/x.md": `---\n"@caisson-sh/z": major\n${name}: patch\n---\n\nText about "${A}".\n`,
    });
    for (const name of [`"${A}"`, `'${A}'`, A, ` "${A}" `])
      expect(await ask({}, {}, waiting(name))).toContain("not in its version");
    for (const name of [`"${A}b"`, `'${A}-b'`])
      expect(await ask({}, {}, waiting(name))).not.toContain("STOPPED");
    // The page in that folder that explains it is no changeset.
    const page = waiting(A)[".changeset/x.md"]!;
    expect(await ask({}, {}, { ".changeset/README.md": page })).not.toContain(
      "STOPPED",
    );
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
    if?: string;
    needs?: string | string[];
    environment?: string;
    permissions: object;
    outputs?: object;
    steps: {
      id?: string;
      name?: string;
      uses?: string;
      run?: string;
      with?: Record<string, unknown>;
      env?: object;
    }[];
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
    expect(pack!.needs).toBe("check");
    expect(publish!.needs).toEqual(["check", "pack"]);
    for (const job of Object.values(workflow.jobs))
      expect(job.if).toBe("github.ref == 'refs/heads/main'");
  });

  test("`publish` gets to know which check it relies on", () => {
    const { check, publish } = workflow.jobs;
    const { id, run: line } = check!.steps.at(-1)!;
    expect([id, line]).toEqual(["check", "node tooling/release/check.ts"]);
    expect(check!.outputs).toEqual({
      attempt: "${{ steps.check.outputs.attempt }}",
      time: "${{ steps.check.outputs.time }}",
    });
    expect(publish!.steps.at(-1)!.env).toMatchObject({
      CHECK_ATTEMPT: "${{ needs.check.outputs.attempt }}",
      CHECK_TIME: "${{ needs.check.outputs.time }}",
    });
  });

  test("no code of a package runs next to the right to publish", () => {
    for (const name of ["publish", "install"])
      expect(workflow.jobs[name]!.steps[0]!.with!["sparse-checkout"]).toBe(
        "tooling/release",
      );
    const seen = new Set<string>();
    const follow = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const code = readFileSync(join(import.meta.dir, file), "utf8");
      for (const [, from] of code.matchAll(/(?:from|import\()\s*"([^"]+)"/g))
        if (!from!.startsWith("node:")) {
          expect(from).toMatch(/^\.\/[a-z-]+\.ts$/);
          follow(from!.slice(2));
        }
    };
    for (const file of ["publish.ts", "install.ts"]) follow(file);
    expect(seen).toContain("fetch-with-timeout.ts");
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
