// Publish the packages in release.json to npm. The release workflow runs this in the one job that npm
// trusts, so it installs nothing and runs no code of a package.
//
//   node tooling/release/publish.ts FOLDER
//
// FOLDER holds the packed files. Everything is checked before the first upload. Then the packages go
// up in groups: a package waits until npm shows everything it needs, and npm is asked for that once more
// directly before the upload. It can be started again after any stop: what npm has is compared with the
// list and not uploaded again.
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type GitHub, need, thisRepository, whyStopped } from "./github.ts";
import {
  type Release,
  checksums,
  fileName,
  isAbove,
  readList,
} from "./list.ts";
import { REGISTRY, askNpm, versionPage } from "./npm.ts";

export interface Options {
  folder: string;
  list: Release[];
  commit: string;
  /** The attempt of the run that this is, and the attempt and time of the check before it. */
  attempt: string;
  checked: { attempt: string; time: number };
  github: GitHub;
  registry: string;
  /** Off in the tests only: it writes into a public log. */
  provenance?: boolean;
  /** All in milliseconds: how long npm may take for an answer, how often it is asked for a new
   *  version, and for how long. */
  limit: number;
  pause: number;
  patience: number;
  say: (line: string) => void;
  /** Gets the whole summary again after every change, so that a cancelled run has one too. */
  report: (summary: string) => void;
}

const SIDE_BY_SIDE = 5;
const UPLOAD_LIMIT = 5 * 60_000;
const CHECK_LIMIT = 6 * 60 * 60_000;

/** npm has this version with other contents. Waiting does not help. */
class OtherContents extends Error {}

/** A version stands on npm without the statement about where it was built. Starting again does not help. */
class NoProvenance extends Error {}

/** What the log says at the end when a release stops. */
export function explain(error: unknown): string {
  const reason = `STOPPED: ${error instanceof Error ? error.message : String(error)}`;
  return error instanceof NoProvenance
    ? `${reason}\nDo not start again. Somebody has to look at this version on npm first.`
    : `${reason}\nA new release goes on from here: nothing is uploaded twice.`;
}

/** A version of one of our packages that another one needs. */
interface Need {
  name: string;
  version: string;
}

type State =
  | "not uploaded"
  | "was on npm already"
  | "was on npm already, published by hand"
  | "npm took it, but does not show it yet"
  | "npm says that it is there already, which is not proven yet"
  | "published"
  | "held back by the stop switch"
  | "held back, because npm does not show what it needs"
  | "held back, because of the newest version on npm"
  | "failed";

/** Put the packages in order: each group needs only what is in the groups before it. */
export function groupsOf(needs: Map<string, string[]>): string[][] {
  const groups: string[][] = [];
  const done = new Set<string>();
  while (done.size < needs.size) {
    const ready = [...needs.keys()].filter(
      (name) =>
        !done.has(name) && needs.get(name)!.every((need) => done.has(need)),
    );
    if (ready.length === 0)
      throw new Error("These packages need each other in a circle.");
    for (const name of ready) done.add(name);
    groups.push(ready);
  }
  return groups;
}

/**
 * Does npm say that it has exactly this version, and nothing else? npm uses three forms: its own look at
 * the list, the answer for a published version (403) and for one that it is still checking (409). One
 * more word or line can be the reason of a refusal, so then it is one.
 */
export function hasItAlready(
  output: string,
  { name, version }: Release,
  registry: string,
): boolean {
  const put = `PUT ${registry}/${name.replace("/", "%2f")} -`;
  const published = `You cannot publish over the previously published versions: ${version}.`;
  const forms = [
    [published],
    [
      "code E403",
      `403 403 Forbidden - ${put} ${published}`,
      "403 In most cases, you or one of your dependencies are requesting a package version that is forbidden by your security policy, or on a server you do not have access to.",
    ],
    [
      "code E409",
      `409 Conflict - ${put} Cannot publish over previously staged version "${version}".`,
    ],
  ];
  const answer = output
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("npm error") &&
        !line.startsWith(
          "npm error A complete log of this run can be found in: ",
        ),
    )
    .join("\n");
  return forms.some(
    (form) => answer === form.map((line) => `npm error ${line}`).join("\n"),
  );
}

export async function publish(options: Options): Promise<void> {
  const { folder, list, commit, github, registry } = options;
  const { attempt, checked, provenance = true, limit, pause } = options;
  const { patience, say, report } = options;
  const byName = new Map(list.map((item) => [item.name, item]));
  const states = new Map<string, State>();
  const withProvenance = new Set<string>();
  /** npm says that no person published these, but a workflow that it trusts. */
  const fromWorkflow = new Set<string>();

  const set = (name: string, state: State): void => {
    states.set(name, state);
    say(`${name}@${byName.get(name)!.version}: ${state}`);
    const rows = list.map(
      (item) =>
        `| ${item.name} | ${item.version} | ${states.get(item.name) ?? "not uploaded"} | ${withProvenance.has(item.name) ? "yes" : ""} |`,
    );
    const out = list
      .filter((item) => /^(published|was on npm)/.test(states.get(item.name)!))
      .map((item) => `${item.name} ${item.version} ${commit} ${item.what}`);
    report(
      `| Package | Version | Result | Provenance |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n\nOn npm now, to copy:\n\n\`\`\`\n${out.join("\n")}\n\`\`\`\n`,
    );
  };

  const ask = (page: string): Promise<unknown> => askNpm(page, registry, limit);

  /** Does npm show this version, with the reviewed contents? */
  const isShown = async (item: Release): Promise<boolean> => {
    const page = (await ask(versionPage(item.name, item.version))) as
      | {
          dist?: { integrity?: string; attestations?: { provenance?: object } };
          _npmUser?: { trustedPublisher?: object };
        }
      | undefined;
    if (page === undefined) return false;
    if (page.dist?.integrity !== item.integrity)
      throw new OtherContents(
        `npm has other contents for ${item.name}@${item.version} than the reviewed file.`,
      );
    if (page.dist.attestations?.provenance) withProvenance.add(item.name);
    if (page._npmUser?.trustedPublisher) fromWorkflow.add(item.name);
    return true;
  };

  // GitHub can start this job again by itself, up to 30 days later. What was checked may have changed.
  if (checked.attempt !== attempt || !(Date.now() - checked.time < CHECK_LIMIT))
    throw new Error(
      "The check was made for another attempt, or more than six hours ago. Start a new release.",
    );
  const stopped = await whyStopped(github);
  if (stopped) throw new Error(stopped);

  // 1. Every file is the reviewed one. Read from it which of our packages it needs.
  const needs = new Map<string, Need[]>();
  for (const item of list) {
    const tarball = fileName(item.name, item.version);
    const file = join(folder, tarball);
    const { sha256, integrity } = checksums(file);
    if (sha256 !== item.sha256 || integrity !== item.integrity)
      throw new Error(`${tarball} is not the reviewed file.`);
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOzf", file, "package/package.json"], {
        encoding: "utf8",
      }),
    ) as Record<string, unknown>;
    if (manifest.name !== item.name || manifest.version !== item.version)
      throw new Error(`${tarball} holds another package or version.`);
    // One name can stand in two of the lists, with two ranges. Both count.
    const wanted = [
      manifest.dependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ]
      .flatMap((some) => Object.entries((some ?? {}) as Record<string, string>))
      .filter(([name]) => name.startsWith("@caisson-sh/"));
    needs.set(
      item.name,
      // The lowest version that fits: our packages name each other as 1.2.3 or ^1.2.3.
      wanted.map(([name, range]) => ({
        name,
        version: range.replace(/^\^/, ""),
      })),
    );
  }
  const groups = groupsOf(
    new Map(
      [...needs].map(([name, wanted]) => [
        name,
        wanted.map((need) => need.name).filter((need) => byName.has(need)),
      ]),
    ),
  );

  /** Does npm show a needed version now? One of this release also with the reviewed contents. */
  const isThere = async ({ name, version }: Need): Promise<boolean> => {
    const item = byName.get(name);
    if (item?.version === version) return isShown(item);
    return (await ask(versionPage(name, version))) !== undefined;
  };

  /** Would this version move `latest` back, or is that not known? */
  const whyNotNewest = async (item: Release): Promise<string | undefined> => {
    const tags = (await ask(
      `-/package/${item.name.replace("/", "%2f")}/dist-tags`,
    )) as { latest?: string } | undefined;
    if (tags?.latest === undefined)
      return `npm does not know ${item.name}. The owner publishes the first version of a new package by hand.`;
    // Equal: an earlier run uploaded it, and npm is still checking it. The upload finds out.
    if (item.version === tags.latest || isAbove(item.version, tags.latest))
      return undefined;
    return `${item.name}@${item.version} is not above ${tags.latest}, the latest version on npm.`;
  };

  // 2. What npm has. Nothing is uploaded unless all of these answers are good.
  await Promise.all(
    list.map(async (item) => {
      if (await isShown(item)) {
        if (fromWorkflow.has(item.name) && !withProvenance.has(item.name))
          throw new NoProvenance(
            `npm shows ${item.name}@${item.version} as published by a workflow, but without its provenance.`,
          );
        return set(
          item.name,
          withProvenance.has(item.name)
            ? "was on npm already"
            : "was on npm already, published by hand",
        );
      }
      const reason = await whyNotNewest(item);
      if (reason) throw new Error(reason);
      set(item.name, "not uploaded");
    }),
  );
  for (const need of [...needs.values()].flat())
    if (
      byName.get(need.name)?.version !== need.version &&
      !(await isThere(need))
    )
      throw new Error(
        `${need.name}@${need.version} is needed, but it is neither on npm nor in release.json.`,
      );

  // 3. Upload, group by group.
  let held: string | undefined;
  const upload = async (item: Release): Promise<void> => {
    // A version can also disappear again: npm removes one that breaks its rules.
    for (const need of needs.get(item.name)!) {
      const there = await isThere(need).catch((error: unknown) =>
        String(error),
      );
      if (there === true) continue;
      say(
        `${item.name} needs ${need.name}@${need.version}: ${there || "npm does not show it"}`,
      );
      return set(
        item.name,
        "held back, because npm does not show what it needs",
      );
    }
    // Asked again too: another version can appear in between, and npm itself goes on without an answer.
    const reason = await whyNotNewest(item).catch((error: unknown) =>
      String(error),
    );
    if (reason) {
      say(`${item.name}: ${reason}`);
      return set(item.name, "held back, because of the newest version on npm");
    }
    if (!held) {
      // Others may have found the switch off in the meantime. A late answer must not turn it on again.
      const stop = await whyStopped(github);
      if (stop) held = stop;
    }
    if (held) return set(item.name, "held back by the stop switch");
    const file = resolve(folder, fileName(item.name, item.version));
    const { failed, output } = await new Promise<{
      failed: boolean;
      output: string;
    }>((done) => {
      // Without --tag npm itself refuses to move `latest` back.
      execFile(
        "npm",
        [
          "publish",
          file,
          `--registry=${registry}`,
          "--access=public",
          "--ignore-scripts",
          // Without it npm would go on in silence when it cannot make a provenance statement.
          `--provenance=${provenance}`,
          "--loglevel=verbose",
        ],
        { timeout: UPLOAD_LIMIT, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) =>
          done({ failed: error !== null, output: `${stdout}\n${stderr}` }),
      );
    });
    if (!failed) return set(item.name, "npm took it, but does not show it yet");
    if (hasItAlready(output, item, registry))
      return set(
        item.name,
        "npm says that it is there already, which is not proven yet",
      );
    // The lines about `oidc` say why npm did not accept this workflow.
    for (const line of output.split("\n"))
      if (/^npm (error|verbose oidc) /.test(line)) say(line);
    set(item.name, "failed");
  };

  for (const [index, group] of groups.entries()) {
    const open = group
      .filter((name) => states.get(name) === "not uploaded")
      .map((name) => byName.get(name)!);
    if (open.length === 0) continue;
    say(`Group ${index + 1} of ${groups.length}: ${open.length} packages`);
    const queue = [...open];
    await Promise.all(
      Array.from({ length: SIDE_BY_SIDE }, async () => {
        for (let item = queue.shift(); item; item = queue.shift())
          await upload(item);
      }),
    );
    if (open.some(({ name }) => states.get(name) === "failed"))
      throw new Error("npm refused an upload. Its reason is above.");
    if (held) throw new Error(held);
    if (open.some(({ name }) => states.get(name)!.startsWith("held back")))
      throw new Error("A package was held back. The reason is above.");

    // npm checks every new version before it shows it, usually for about five minutes.
    const end = Date.now() + patience;
    for (;;) {
      let trouble = "";
      const bare: Release[] = [];
      const missing = open.filter(
        ({ name }) => states.get(name) !== "published",
      );
      await Promise.all(
        missing.map(async (item) => {
          try {
            if (!(await isShown(item))) return;
            if (withProvenance.has(item.name)) set(item.name, "published");
            else bare.push(item);
          } catch (error) {
            if (error instanceof OtherContents) throw error;
            trouble = ` Last trouble: ${String(error)}.`;
          }
        }),
      );
      if (open.every(({ name }) => states.get(name) === "published")) break;
      const [first] = bare;
      if (Date.now() >= end && first)
        throw new NoProvenance(
          `npm shows ${first.name}@${first.version}, but without its provenance. A new start could take it for a version that was published by hand.`,
        );
      if (Date.now() >= end)
        throw new Error(
          `npm took an upload, but did not show it in time.${trouble} Start a new release later.`,
        );
      await sleep(pause);
    }
  }
}

if (import.meta.main) {
  const folder = process.argv[2];
  if (folder === undefined) throw new Error("usage: publish.ts FOLDER");
  try {
    const summary = need("GITHUB_STEP_SUMMARY");
    await publish({
      folder,
      list: readList(),
      commit: need("GITHUB_SHA"),
      attempt: need("GITHUB_RUN_ATTEMPT"),
      checked: {
        attempt: need("CHECK_ATTEMPT"),
        time: Number(need("CHECK_TIME")),
      },
      github: thisRepository(),
      registry: REGISTRY,
      limit: 15_000,
      pause: 15_000,
      patience: 30 * 60_000,
      say: (line) => process.stdout.write(`${line}\n`),
      report: (text) => writeFileSync(summary, text),
    });
  } catch (error) {
    process.stdout.write(`${explain(error)}\n`);
    process.exit(1);
  }
}
