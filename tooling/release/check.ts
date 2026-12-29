// May this commit be released? The first job of the release workflow asks this. It has only reading
// rights, and nothing is built or published if one answer is no.
//
//   COMMIT=<full id> node tooling/release/check.ts
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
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
  /** Which attempt of this run it is. GitHub counts them. */
  attempt: string;
  list: Release[];
  registry: string;
  /** The checkout of the commit. */
  root: string;
  say: (line: string) => void;
  /** Gets what the job that publishes has to know about this check. */
  handOn: (text: string) => void;
}

const APPROVAL =
  /^Approved for release: ([0-9a-f]{40}), read by (\p{L}{2}[\p{L}\p{N} .-]{0,58})$/u;

/** The words of a name, to compare names: "Codex 5.1" and "codex" share one. */
function wordsOf(name: string): string[] {
  return name.toLowerCase().match(/\p{L}{2,}/gu) ?? [];
}

interface WorkflowRun {
  run_number: number;
  status: string;
  conclusion: string | null;
}

export async function check(options: Options): Promise<void> {
  const { github, commit, sha, ref, ownerId, list, registry, root } = options;
  const { attempt, say, handOn } = options;
  const start = Date.now();
  const ask = (page: string): Promise<unknown> => askGitHub(github, page);
  const askAll = async <T>(page: string): Promise<T[]> => {
    const all: T[] = [];
    for (let number = 1; ; number += 1) {
      const part = (await ask(`${page}?per_page=100&page=${number}`)) as T[];
      all.push(...part);
      if (part.length < 100) return all;
    }
  };

  const stopped = await whyStopped(github);
  if (stopped) throw new Error(stopped);

  // 1. The approved commit, the newest one on main and from main.
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error("Give the full id of the approved commit.");
  if (ref !== "refs/heads/main")
    throw new Error("A release starts from main only.");
  if (commit !== sha)
    throw new Error(`This runs on ${sha}, not on the approved ${commit}.`);
  const compared = (await ask(`compare/${commit}...main`)) as
    | { status: string }
    | undefined;
  if (compared?.status !== "identical")
    throw new Error(`${commit} is not the newest commit on main.`);
  say("The commit is the newest one on main, and it is the approved one.");

  // 2. Every full run on exactly this commit is finished, and the newest one is green. Only runs that
  // the push to main started count: a run by hand can leave out jobs.
  for (const workflow of ["ci", "security"]) {
    const { total_count: count, workflow_runs: runs } = (await ask(
      `actions/workflows/${workflow}.yml/runs?branch=main&event=push&head_sha=${commit}&per_page=100`,
    )) as { total_count: number; workflow_runs: WorkflowRun[] };
    if (count > runs.length)
      throw new Error(`"${workflow}" has too many runs on ${commit}.`);
    const newest = [...runs].sort((a, b) => b.run_number - a.run_number)[0];
    if (
      newest?.conclusion !== "success" ||
      runs.some(({ status }) => status !== "completed")
    )
      throw new Error(`"${workflow}" is not finished and green on ${commit}.`);
    say(`"${workflow}" is green on this commit.`);
  }

  // 3. A pull request brought it, and there it says that somebody read the same files who wrote none of it.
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
  // Everybody can comment in a public repository. Only the owner's login counts.
  const comments = await askAll<{ user: { id: number } | null; body: string }>(
    `issues/${pull.number}/comments`,
  );
  const approvals = comments
    .filter(({ user }) => user?.id === ownerId)
    .flatMap(({ body }) => body.split(/\r?\n/))
    .flatMap((line) => {
      const [, id, reader] = APPROVAL.exec(line.trim()) ?? [];
      return id && reader ? [{ id, reader }] : [];
    });
  if (approvals.length === 0)
    throw new Error(`Pull request ${pull.number} has no approval by a reader.`);
  const tree = await treeOf(commit);
  const same: typeof approvals = [];
  for (const approval of approvals)
    if (tree !== undefined && (await treeOf(approval.id)) === tree)
      same.push(approval);
  if (same.length === 0)
    throw new Error(
      `The reader of pull request ${pull.number} read other files than those of ${commit}.`,
    );
  const commits = await askAll<{
    commit: { author: { name: string } | null; message: string };
  }>(`pulls/${pull.number}/commits`);
  // GitHub shows no more than 250.
  if (commits.length === 0 || commits.length >= 250)
    throw new Error(
      `GitHub does not show all commits of pull request ${pull.number}.`,
    );
  const authors = new Set(
    commits
      .flatMap(({ commit: { author, message } }) => [
        author?.name ?? "",
        ...Array.from(
          message.matchAll(/^[ \t]*co-authored-by:([^<\n]*)/gim),
          ([, name]) => name!,
        ),
      ])
      .flatMap(wordsOf),
  );
  const outside = same.find(
    ({ reader }) => !wordsOf(reader).some((word) => authors.has(word)),
  );
  if (!outside)
    throw new Error(
      `${same[0]!.reader} wrote a part of pull request ${pull.number}. Somebody else has to read it.`,
    );
  say(
    `Pull request ${pull.number} says that ${outside.reader} read ${outside.id}.`,
  );

  // 4. The version numbers say honestly how much changes.
  const pending = readdirSync(join(root, ".changeset"))
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => readFileSync(join(root, ".changeset", file), "utf8"));
  for (const { name, version, change } of list) {
    // The names stand between the first two lines of dashes, with or without quotes.
    const itself = new RegExp(`${name}(?![\\w.-])`);
    if (pending.some((text) => itself.test(text.split(/^---$/m)[1] ?? "")))
      throw new Error(
        `${name} has a changeset that is not in its version yet. Raise the versions first.`,
      );
    const page = (await askNpm(name.replace("/", "%2f"), registry)) as
      | { versions: Record<string, unknown> }
      | undefined;
    const before = Object.keys(page?.versions ?? {})
      .filter((one) => !one.includes("-") && isAbove(version, one))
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
  handOn(`attempt=${attempt}\ntime=${start}\n`);
}

if (import.meta.main) {
  try {
    await check({
      github: thisRepository(),
      commit: need("COMMIT"),
      sha: need("GITHUB_SHA"),
      ref: need("GITHUB_REF"),
      ownerId: Number(need("GITHUB_REPOSITORY_OWNER_ID")),
      attempt: need("GITHUB_RUN_ATTEMPT"),
      list: readList(),
      registry: REGISTRY,
      root: need("GITHUB_WORKSPACE"),
      say: (line) => process.stdout.write(`${line}\n`),
      handOn: (text) => appendFileSync(need("GITHUB_OUTPUT"), text),
    });
  } catch (error) {
    process.stdout.write(
      `STOPPED: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
