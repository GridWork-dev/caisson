// May this commit be released? The first job of the release workflow asks this. It has only reading
// rights, and nothing is built or published if one answer is no.
//
//   COMMIT=<full id> node tooling/release/check.ts
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type GitHub,
  askGitHub,
  need,
  thisRepository,
  whyStopped,
} from "./github.ts";
import {
  type Release,
  isAbove,
  isHonest,
  largest,
  readList,
  sizesIn,
} from "./list.ts";
import { REGISTRY, askNpm } from "./npm.ts";

export interface Options {
  github: GitHub;
  /** The commit that was approved, as given to the workflow. */
  commit: string;
  /** The commit and branch that the workflow runs on, and the id of the repository's owner. */
  sha: string;
  ref: string;
  ownerId: number;
  list: Release[];
  registry: string;
  /** The checkout of the commit. */
  root: string;
  say: (line: string) => void;
}

const APPROVAL = /^Approved for release: ([0-9a-f]{40})$/;

interface WorkflowRun {
  run_number: number;
  status: string;
  conclusion: string | null;
}

export async function check(options: Options): Promise<void> {
  const { github, commit, sha, ref, ownerId, list, registry, root } = options;
  const { say } = options;
  const ask = (page: string): Promise<unknown> => askGitHub(github, page);

  const stopped = await whyStopped(github);
  if (stopped) throw new Error(stopped);

  // 1. The approved commit, on main and from main.
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error("Give the full id of the approved commit.");
  if (ref !== "refs/heads/main")
    throw new Error("A release starts from main only.");
  if (commit !== sha)
    throw new Error(`This runs on ${sha}, not on the approved ${commit}.`);
  const compared = (await ask(`compare/${commit}...main`)) as
    | { status: string }
    | undefined;
  if (compared?.status !== "identical" && compared?.status !== "ahead")
    throw new Error(`${commit} is not on main.`);
  say("The commit is on main, and it is the approved one.");

  // 2. Every full run on exactly this commit is finished, and the newest one is green.
  for (const workflow of ["ci", "security"]) {
    const { workflow_runs: runs } = (await ask(
      `actions/workflows/${workflow}.yml/runs?branch=main&head_sha=${commit}&per_page=100`,
    )) as { workflow_runs: WorkflowRun[] };
    const newest = [...runs].sort((a, b) => b.run_number - a.run_number)[0];
    if (
      newest?.conclusion !== "success" ||
      runs.some(({ status }) => status !== "completed")
    )
      throw new Error(`"${workflow}" is not finished and green on ${commit}.`);
    say(`"${workflow}" is green on this commit.`);
  }

  // 3. A pull request brought it, and an outside reader approved the same files there.
  const pulls = (await ask(`commits/${commit}/pulls`)) as {
    number: number;
    merged_at: string | null;
    merge_commit_sha: string | null;
    base: { ref: string };
  }[];
  const pull = pulls.find(
    (one) =>
      one.merged_at !== null &&
      one.merge_commit_sha === commit &&
      one.base.ref === "main",
  );
  if (!pull) throw new Error(`No merged pull request brought ${commit}.`);
  const treeOf = async (id: string): Promise<string | undefined> => {
    const found = (await ask(`git/commits/${id}`)) as
      | { tree: { sha: string } }
      | undefined;
    return found?.tree.sha;
  };
  const read: string[] = [];
  for (let page = 1; ; page += 1) {
    const comments = (await ask(
      `issues/${pull.number}/comments?per_page=100&page=${page}`,
    )) as { user: { id: number } | null; body: string }[];
    // Everybody can comment in a public repository. Only the owner's login counts.
    for (const { user, body } of comments)
      if (user?.id === ownerId)
        for (const line of body.split(/\r?\n/)) {
          const id = APPROVAL.exec(line.trim())?.[1];
          if (id) read.push(id);
        }
    if (comments.length < 100) break;
  }
  if (read.length === 0)
    throw new Error(`Pull request ${pull.number} has no approval by a reader.`);
  const tree = await treeOf(commit);
  let approved: string | undefined;
  for (const id of read)
    if (tree !== undefined && (await treeOf(id)) === tree) approved = id;
  if (!approved)
    throw new Error(
      `The reader of pull request ${pull.number} read other files than those of ${commit}.`,
    );
  say(`Pull request ${pull.number}: a reader approved ${approved}.`);

  // 4. The version numbers say honestly how much changes.
  const pending = readdirSync(join(root, ".changeset"))
    .filter((file) => file.endsWith(".md"))
    .map((file) => readFileSync(join(root, ".changeset", file), "utf8"));
  for (const { name, version, change } of list) {
    if (pending.some((text) => text.split(/^---$/m)[1]?.includes(`"${name}"`)))
      throw new Error(
        `${name} has a changeset that is not in its version yet. Raise the versions first.`,
      );
    const page = (await askNpm(name.replace("/", "%2f"), registry)) as
      | { versions: Record<string, unknown> }
      | undefined;
    const before = Object.keys(page?.versions ?? {})
      .filter((one) => isAbove(version, one))
      .reduce((a, b) => (a !== "" && isAbove(a, b) ? a : b), "");
    if (before === "")
      throw new Error(
        `npm does not know ${name}, or no version below ${version}.`,
      );
    const folder = join(root, "packages", name.split("/")[1]!);
    const changelog = readFileSync(join(folder, "CHANGELOG.md"), "utf8");
    const size = largest([change, ...sizesIn(changelog, before, version)]);
    if (!isHonest(before, version, size))
      throw new Error(
        `${name}: ${before} to ${version} is too small a step for a ${size} change.`,
      );
    say(`${name}: ${before} to ${version}, ${size}`);
  }
}

if (import.meta.main) {
  try {
    await check({
      github: thisRepository(),
      commit: need("COMMIT"),
      sha: need("GITHUB_SHA"),
      ref: need("GITHUB_REF"),
      ownerId: Number(need("GITHUB_REPOSITORY_OWNER_ID")),
      list: readList(),
      registry: REGISTRY,
      root: need("GITHUB_WORKSPACE"),
      say: (line) => process.stdout.write(`${line}\n`),
    });
  } catch (error) {
    process.stdout.write(
      `STOPPED: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
