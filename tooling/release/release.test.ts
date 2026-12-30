// The upload against a made-up registry on 127.0.0.1. Node and npm are the real ones, and npm also does
// its real exchange of the workflow's identity for a short-lived token.
import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { appendFileSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Release, checksums, fileName } from "./list";
import { explain, groupsOf, hasItAlready } from "./publish";

const TMP = mkdtempSync(join(tmpdir(), "release-test-"));

/** The runs that have not ended yet. Each one is a process group of its own, with the npm that it starts. */
const running = new Set<number>();
function end(pid: number): void {
  running.delete(pid);
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of it is left.
  }
}
afterAll(() => {
  for (const pid of running) end(pid);
  rmSync(TMP, { recursive: true, force: true });
});

const A = "@caisson-sh/a";
const B = "@caisson-sh/b";
const C = "@caisson-sh/c";
const COMMIT = "a".repeat(40);

interface Stored {
  integrity: string;
  /** Uploaded, but still being checked by npm until this time. */
  shownAt: number;
  provenance: boolean;
  /** Published by a workflow, not by a person. */
  trusted?: boolean;
}

/** The parts of npm's registry that a release uses, and the stop switch on GitHub. */
class Registry {
  packages = new Map<
    string,
    { latest: string; versions: Map<string, Stored> }
  >();
  uploads: string[] = [];
  /** npm's own check of a new version takes this long. */
  checkTime = 300;
  /** Uploads get a statement about where they were built. */
  signs = true;
  /** The state of the release workflow. */
  state = "active";
  /** Answer a request in another way than npm would. */
  trouble?: (
    method: string,
    path: string,
  ) => Response | undefined | Promise<Response | undefined>;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: (request) => this.answer(request),
  });
  url = `http://127.0.0.1:${this.server.port}`;

  /** Published by hand, some time ago. */
  has(name: string, latest: string, integrity = "sha512-old"): void {
    const versions = this.packages.get(name)?.versions ?? new Map();
    versions.set(latest, { integrity, shownAt: 0, provenance: false });
    this.packages.set(name, { latest, versions });
  }

  async answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const path = decodeURIComponent(pathname).slice(1);
    const special = await this.trouble?.(request.method, path);
    if (special) return special;
    if (path === "repos/o/r/actions/workflows/release.yml")
      return Response.json({ state: this.state });
    if (path === "identity") {
      const claims = btoa(JSON.stringify({ repository_visibility: "private" }));
      return Response.json({ value: `e30.${claims}.x` });
    }
    if (path.startsWith("-/npm/v1/oidc/token/exchange/package/"))
      return Response.json({ token: "short-lived" });
    const tags = /^-\/package\/(.+)\/dist-tags$/.exec(path)?.[1];
    const [, name = "", version] =
      /^(@[^/]+\/[^/]+)(?:\/(.+))?$/.exec(tags ?? path) ?? [];
    const found = this.packages.get(name);
    if (!found) return Response.json({ error: "Not found" }, { status: 404 });
    if (tags) return Response.json({ latest: found.latest });
    if (request.method === "PUT") return this.put(name, request);
    const shown = [...found.versions].filter(
      ([, { shownAt }]) => shownAt <= Date.now(),
    );
    const pages = Object.fromEntries(
      shown.map(([v, { integrity, provenance, trusted }]) => {
        const attestations = provenance ? { provenance: {} } : undefined;
        const _npmUser = trusted ? { trustedPublisher: { id: "github" } } : {};
        const dist = { integrity, attestations };
        return [v, { name, version: v, dist, _npmUser }];
      }),
    );
    if (version)
      return pages[version]
        ? Response.json(pages[version])
        : Response.json("version not found", { status: 404 });
    return Response.json({
      name,
      "dist-tags": { latest: found.latest },
      versions: pages,
    });
  }

  async put(name: string, request: Request): Promise<Response> {
    const found = this.packages.get(name)!;
    if (request.headers.get("authorization") !== "Bearer short-lived")
      return Response.json({ error: "no login" }, { status: 401 });
    const body = (await request.json()) as {
      "dist-tags": Record<string, string>;
      _attachments: Record<string, { data: string }>;
      versions: Record<string, object>;
    };
    const [version = ""] = Object.keys(body.versions);
    const there = found.versions.get(version);
    if (there && there.shownAt <= Date.now())
      return Response.json(
        {
          error: `You cannot publish over the previously published versions: ${version}.`,
        },
        { status: 403 },
      );
    if (there)
      return Response.json(
        {
          error: `Cannot publish over previously staged version "${version}".`,
        },
        { status: 409 },
      );
    const data = Object.values(body._attachments)[0]!.data;
    const hash = new Bun.CryptoHasher("sha512").update(data, "base64");
    found.versions.set(version, {
      integrity: `sha512-${hash.digest("base64")}`,
      shownAt: Date.now() + this.checkTime,
      provenance: this.signs,
      trusted: true,
    });
    found.latest = body["dist-tags"].latest ?? found.latest;
    this.uploads.push(`${name}@${version}`);
    return Response.json({ ok: true }, { status: 201 });
  }
}

let folders = 0;
/** Packed files as the build job hands them on. `needs` are exact versions, `more` are other fields. */
function packed(
  packages: [
    name: string,
    version: string,
    needs?: Record<string, string>,
    more?: object,
  ][],
): { folder: string; list: Release[] } {
  const folder = join(TMP, String((folders += 1)));
  mkdirSync(join(folder, "package"), { recursive: true });
  const list = packages.map(([name, version, dependencies = {}, more]) => {
    const manifest = { name, version, dependencies, ...more };
    writeFileSync(
      join(folder, "package", "package.json"),
      JSON.stringify(manifest),
    );
    const file = join(folder, fileName(name, version));
    execFileSync("tar", ["-czf", file, "-C", folder, "package"]);
    const what = `What is new in ${version}.`;
    const change = "minor" as const;
    return { name, version, change, what, ...checksums(file) };
  });
  return { folder, list };
}

const CHAIN: Parameters<typeof packed>[0] = [
  [C, "2.0.0", { [A]: "1.1.0" }],
  [B, "3.0.1", { [A]: "1.1.0" }],
  [A, "1.1.0"],
];

/** A registry that has the versions before those of CHAIN. */
function before(): Registry {
  const registry = new Registry();
  registry.has(A, "1.0.0");
  registry.has(B, "3.0.0");
  registry.has(C, "1.9.9");
  return registry;
}

interface Run {
  child: ChildProcess;
  done: Promise<{ code: number | null; output: string; summary: string }>;
}

/**
 * Run the upload in Node, as in the workflow. It is ended after `mostMs`: a case lasts 60 seconds at most,
 * and must leave no run behind.
 */
function release(
  registry: Registry,
  { folder, list }: ReturnType<typeof packed>,
  changes: object = {},
  path = process.env.PATH,
  mostMs = 45_000,
): Run {
  const home = mkdtempSync(join(TMP, "home-"));
  const summary = join(home, "summary");
  writeFileSync(summary, "");
  const options = {
    folder,
    list,
    commit: COMMIT,
    attempt: "1",
    checked: { attempt: "1", time: Date.now() },
    github: { api: registry.url, repository: "o/r", token: "t" },
    registry: registry.url,
    // Provenance goes into a public log, so only the case with a made-up npm asks for it.
    provenance: false,
    limit: 20_000,
    pause: 50,
    patience: 20_000,
    ...changes,
  };
  const script = `
    import { writeFileSync } from "node:fs";
    import { explain, publish } from ${JSON.stringify(join(import.meta.dir, "publish.ts"))};
    const say = (line) => console.log(line);
    const report = (text) => writeFileSync(${JSON.stringify(summary)}, text);
    try {
      await publish({ ...${JSON.stringify(options)}, say, report });
    } catch (error) {
      say(explain(error));
      process.exit(1);
    }`;
  const child = spawn("node", ["--input-type=module", "-e", script], {
    env: {
      PATH: path,
      HOME: home,
      GITHUB_ACTIONS: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${registry.url}/identity`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
      npm_config_update_notifier: "false",
      npm_config_fetch_retries: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // a process group of its own
  });
  const pid = child.pid!;
  running.add(pid);
  const timer = setTimeout(() => end(pid), mostMs);
  let output = "";
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  const done = new Promise<Awaited<Run["done"]>>((resolve) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      end(pid);
      resolve({ code, output, summary: readFileSync(summary, "utf8") });
    }),
  );
  return { child, done };
}

describe.concurrent("publish", () => {
  test("uploads everything once, and nothing before npm shows what it needs", async () => {
    const registry = before();
    const seen: string[] = [];
    registry.trouble = (method, path) => {
      if (method === "PUT" && path !== A)
        seen.push(
          (registry.packages.get(A)!.versions.get("1.1.0")?.shownAt ??
            Infinity) <= Date.now()
            ? "shown"
            : "too early",
        );
      return undefined;
    };
    const { code, output, summary } = await release(registry, packed(CHAIN))
      .done;
    expect(output).not.toContain("Error");
    expect(code).toBe(0);
    expect(registry.uploads[0]).toBe(`${A}@1.1.0`);
    expect([...registry.uploads].sort()).toEqual([
      `${A}@1.1.0`,
      `${B}@3.0.1`,
      `${C}@2.0.0`,
    ]);
    expect(seen).toEqual(["shown", "shown"]);
    expect(registry.packages.get(B)!.latest).toBe("3.0.1");
    expect(summary.match(/\| published \|/g)).toHaveLength(3);
    // The line to copy: package, version, commit, what changed.
    expect(summary).toContain(`\n${B} 3.0.1 ${COMMIT} What is new in 3.0.1.\n`);
  }, 60_000);

  test("goes on after a stop in the middle, and uploads nothing twice", async () => {
    const registry = before();
    registry.checkTime = 3_000;
    const files = packed(CHAIN);
    const first = release(registry, files);
    while (registry.uploads.length === 0) await Bun.sleep(20);
    first.child.kill("SIGKILL");
    await first.done;
    const second = await release(registry, files).done;
    expect(second.output).toContain(`${A}@1.1.0: npm says that it is there`);
    expect(second.code).toBe(0);
    expect([...registry.uploads].sort()).toEqual([
      `${A}@1.1.0`,
      `${B}@3.0.1`,
      `${C}@2.0.0`,
    ]);
    const third = await release(registry, files).done;
    expect(third.code).toBe(0);
    expect(third.summary.match(/was on npm already \| yes/g)).toHaveLength(3);
    expect(third.summary).toContain(`\n${A} 1.1.0 ${COMMIT} What is new`);
    expect(registry.uploads).toHaveLength(3);
  }, 60_000);

  test("two runs at the same time upload each version once", async () => {
    const registry = before();
    const files = packed(CHAIN);
    const runs = [release(registry, files), release(registry, files)];
    const results = await Promise.all(runs.map(({ done }) => done));
    expect(results.map(({ code }) => code)).toEqual([0, 0]);
    expect(registry.uploads).toHaveLength(3);
  }, 60_000);

  test("the stop switch is off: nothing goes out", async () => {
    const registry = before();
    registry.state = "disabled_manually";
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain("Publishing is switched off");
    // Stopped before anything else, not only before the first upload.
    expect(output).not.toContain("not uploaded");
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("the stop switch is read again before each package", async () => {
    const registry = before();
    // Somebody turns it while the first package is on its way.
    registry.trouble = (method) => {
      if (method === "PUT") registry.state = "disabled_manually";
      return undefined;
    };
    const { code, output, summary } = await release(registry, packed(CHAIN))
      .done;
    expect(code).toBe(1);
    expect(output).toContain("Publishing is switched off");
    expect(registry.uploads).toEqual([`${A}@1.1.0`]);
    expect(summary).toContain(`| ${A} | 1.1.0 | published |`);
    expect(summary.match(/held back by the stop switch/g)).toHaveLength(2);
  }, 60_000);

  test("a stop switch that does not answer means stop", async () => {
    const registry = before();
    let reads = 0;
    registry.trouble = (_, path) =>
      path.startsWith("repos/") && ++reads > 1
        ? new Response("", { status: 503 })
        : undefined;
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain("could not be read, so nothing goes out");
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a late answer does not turn the stop switch on again", async () => {
    const others = [1, 2, 3, 4, 5, 6, 7].map((n) => `@caisson-sh/other-${n}`);
    const registry = new Registry();
    for (const name of others) registry.has(name, "1.0.0");
    let reads = 0;
    registry.trouble = async (_, path) => {
      if (!path.startsWith("repos/")) return undefined;
      reads += 1;
      // The first read is the one at the start. The second is quick and says off. The others were asked
      // together with it, and answer late.
      if (reads === 2) return Response.json({ state: "disabled_manually" });
      if (reads > 2) await Bun.sleep(500);
      return Response.json({ state: "active" });
    };
    const files = packed(
      others.map((name): (typeof CHAIN)[number] => [name, "1.1.0"]),
    );
    const { code, output, summary } = await release(registry, files).done;
    expect(code).toBe(1);
    expect(output).toContain("Publishing is switched off");
    expect(registry.uploads).toEqual([]);
    expect(summary.match(/held back by the stop switch/g)).toHaveLength(7);
  }, 60_000);

  test("a job that is started again needs a new check", async () => {
    const now = Date.now();
    for (const changes of [
      { attempt: "2" },
      { checked: { attempt: "1", time: now - 6 * 60 * 60_000 } },
      { checked: { attempt: "1", time: "no time" } },
    ]) {
      const registry = before();
      const files = packed(CHAIN);
      const { code, output } = await release(registry, files, changes).done;
      expect(code).toBe(1);
      expect(output).toContain("Start a new release.");
      expect(output).not.toContain("not uploaded");
      expect(registry.uploads).toEqual([]);
    }
    const checked = { attempt: "1", time: now - 5 * 60 * 60_000 };
    const files = packed([[A, "1.1.0"]]);
    expect((await release(before(), files, { checked }).done).code).toBe(0);
  }, 60_000);

  test("without provenance an upload does not count as published", async () => {
    const registry = before();
    registry.signs = false;
    const files = packed(CHAIN);
    // The first start uploads it and stops. A second one finds it on npm, and stops too.
    for (const patience of [1_500, 20_000]) {
      const run = await release(registry, files, { patience }).done;
      expect(run.code).toBe(1);
      expect(run.output).toContain("without its provenance");
      expect(run.output).toContain("Do not start again. Somebody has to look");
      expect(run.output).not.toContain("A new release goes on");
      expect(registry.uploads).toEqual([`${A}@1.1.0`]);
      expect(run.summary).not.toContain(COMMIT);
    }
  }, 60_000);

  test("a version that was published by hand is named so, and stops nothing", async () => {
    const registry = before();
    const files = packed(CHAIN);
    const { integrity } = files.list.find(({ name }) => name === A)!;
    registry.has(A, "1.1.0", integrity);
    const { code, summary } = await release(registry, files).done;
    expect(code).toBe(0);
    expect(summary).toContain(
      `| ${A} | 1.1.0 | was on npm already, published by hand |  |`,
    );
    expect(summary).toContain(`| ${B} | 3.0.1 | published | yes |`);
    expect(registry.uploads).toHaveLength(2);
  }, 60_000);

  test("asks for `latest` again before each upload", async () => {
    // While the first package goes up, something happens to the second.
    const happens: ((registry: Registry) => void)[] = [
      (registry) => registry.has(B, "3.1.0"),
      (registry) => {
        registry.trouble = (_, path) =>
          path === `-/package/${B}/dist-tags`
            ? new Response("", { status: 503 })
            : undefined;
      },
      (registry) => registry.packages.delete(B),
    ];
    const reasons = ["is not above 3.1.0", "answered 503", "does not know"];
    await Promise.all(
      happens.map(async (happen, i) => {
        const registry = before();
        registry.trouble = (method, path) => {
          if (method === "PUT" && path === A) happen(registry);
          return undefined;
        };
        const files = packed(CHAIN);
        const { code, output, summary } = await release(registry, files).done;
        expect(code).toBe(1);
        expect(output).toMatch(new RegExp(`${B}: .*${reasons[i]}`));
        expect(output).toContain("A package was held back.");
        expect(summary).toContain(`| ${B} | 3.0.1 | held back, because of the`);
        expect([...registry.uploads].sort()).toEqual([
          `${A}@1.1.0`,
          `${C}@2.0.0`,
        ]);
      }),
    );
  }, 60_000);

  test("asks npm for provenance, and never for a tag", async () => {
    const folder = mkdtempSync(join(TMP, "npm-"));
    const words = join(folder, "words");
    // Stands in for npm: notes how it was called, and fails.
    writeFileSync(
      join(folder, "npm"),
      `#!/bin/sh\necho "$@" > "${words}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const path = `${folder}:${process.env.PATH}`;
    // Left out, so that it is what the workflow uses.
    const changes = { provenance: undefined };
    const files = packed([[A, "1.1.0"]]);
    const { code } = await release(before(), files, changes, path).done;
    expect(code).toBe(1);
    const called = readFileSync(words, "utf8");
    expect(called).toStartWith("publish /");
    expect(called).toContain("--provenance=true");
    expect(called).toContain("--ignore-scripts");
    expect(called).not.toContain("--tag");
  }, 60_000);

  test("one changed file stops everything", async () => {
    const registry = before();
    const files = packed(CHAIN);
    const { name, version } = files.list[0]!;
    appendFileSync(join(files.folder, fileName(name, version)), "x");
    const { code, output } = await release(registry, files).done;
    expect(code).toBe(1);
    expect(output).toContain("caisson-sh-c-2.0.0.tgz is not the reviewed file");
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a version with other contents on npm stops everything", async () => {
    const registry = before();
    registry.has(B, "3.0.1", "sha512-other");
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain(`npm has other contents for ${B}@3.0.1`);
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a version below `latest` stops everything", async () => {
    const registry = before();
    registry.has(B, "3.1.0");
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain(`${B}@3.0.1 is not above 3.1.0`);
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a package that npm does not know stops everything", async () => {
    const registry = before();
    registry.packages.delete(C);
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain(`npm does not know ${C}.`);
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a needed version that is nowhere stops everything", async () => {
    const registry = before();
    const files = packed([[B, "3.0.1", { [A]: "1.1.0" }]]);
    const { code, output } = await release(registry, files).done;
    expect(code).toBe(1);
    expect(output).toContain(`${A}@1.1.0 is needed, but it is neither on npm`);
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("a need counts in each of the three lists, also when it stands in two", async () => {
    // 1.1.0 is nowhere, but 1.0.0 is on npm.
    const nowhere = { [A]: "1.1.0" };
    const there = { [A]: "^1.0.0" };
    const manifests: [needs: Record<string, string>, more: object][] = [
      [nowhere, { peerDependencies: there }],
      [nowhere, { optionalDependencies: there }],
      [there, { peerDependencies: nowhere }],
      [{}, { peerDependencies: nowhere }],
      [{}, { optionalDependencies: nowhere }],
    ];
    await Promise.all(
      manifests.map(async ([needs, more]) => {
        const registry = before();
        const files = packed([[B, "3.0.1", needs, more]]);
        const { code, output } = await release(registry, files).done;
        expect(code).toBe(1);
        expect(output).toContain(`${A}@1.1.0 is needed, but it is neither on`);
        expect(registry.uploads).toEqual([]);
      }),
    );
  }, 60_000);

  test("a file that holds another package or version stops everything", async () => {
    for (const other of [{ name: B }, { version: "1.1.1" }]) {
      const registry = before();
      const { folder, list } = packed([[A, "1.1.0"]]);
      // The checksums are right, but the list calls the file something else.
      const item = { ...list[0]!, ...other };
      copyFileSync(
        join(folder, fileName(A, "1.1.0")),
        join(folder, fileName(item.name, item.version)),
      );
      const files = { folder, list: [item] };
      const { code, output } = await release(registry, files).done;
      expect(code).toBe(1);
      expect(output).toContain("holds another package or version");
      expect(registry.uploads).toEqual([]);
    }
  }, 60_000);

  test("what npm does not show in time holds back all that needs it", async () => {
    const registry = before();
    registry.checkTime = 60_000;
    const run = release(registry, packed(CHAIN), { patience: 500 });
    const { code, output, summary } = await run.done;
    expect(code).toBe(1);
    expect(output).toContain("did not show it in time");
    expect(summary).toContain(`| ${A} | 1.1.0 | npm took it, but does not`);
    expect(registry.uploads).toEqual([`${A}@1.1.0`]);
  }, 60_000);

  test("asks for the needs before each upload, not only before each group", async () => {
    const others = [1, 2, 3, 4, 5, 6].map((n) => `@caisson-sh/other-${n}`);
    // Five go up side by side. While they do, something happens to the version that all of them need.
    const happens: ((registry: Registry) => void)[] = [
      (registry) => registry.packages.get(A)!.versions.delete("1.1.0"),
      (registry) => registry.has(A, "1.1.0", "sha512-other"),
      (registry) => {
        registry.trouble = (_, path) =>
          path === `${A}/1.1.0` ? new Response("", { status: 503 }) : undefined;
      },
    ];
    const reasons = ["npm does not show it", "other contents", "answered 503"];
    await Promise.all(
      happens.map(async (happen, i) => {
        const registry = before();
        for (const name of others) registry.has(name, "1.0.0");
        registry.trouble = (method, path) => {
          if (method === "PUT" && path !== A) happen(registry);
          return undefined;
        };
        const files = packed([
          [A, "1.1.0"],
          ...others.map((name): (typeof CHAIN)[number] => [
            name,
            "1.1.0",
            { [A]: "1.1.0" },
          ]),
        ]);
        const { code, output, summary } = await release(registry, files).done;
        expect(code).toBe(1);
        expect(output).toMatch(
          new RegExp(`other-6 needs ${A}@1.1.0: .*${reasons[i]}`),
        );
        expect(output).toContain("A package was held back.");
        expect(summary).toContain("| @caisson-sh/other-6 | 1.1.0 | held back,");
        expect(registry.uploads).toHaveLength(6);
        expect(registry.uploads).not.toContain("@caisson-sh/other-6@1.1.0");
      }),
    );
  }, 60_000);

  test("`it is there already` is no proof, and with more behind it it is a refusal", async () => {
    const words = 'Cannot publish over previously staged version "1.1.0".';
    const answer = async (error: string) => {
      const registry = before();
      registry.trouble = (method, path) =>
        method === "PUT" && path === A
          ? Response.json({ error }, { status: 409 })
          : undefined;
      const files = packed(CHAIN);
      const run = await release(registry, files, { patience: 500 }).done;
      expect(run.code).toBe(1);
      expect(registry.uploads).toEqual([]);
      return run;
    };
    const [exact, line, word] = await Promise.all([
      answer(words),
      answer(`${words}\nThis package is blocked.`),
      answer(`${words} This package is blocked.`),
    ]);
    expect(exact.output).toContain("did not show it in time");
    expect(exact.summary).toContain(`| ${A} | 1.1.0 | npm says that it is`);
    // Not among the lines to copy.
    expect(exact.summary).not.toContain(COMMIT);
    for (const refused of [line, word]) {
      expect(refused.output).toContain("npm refused an upload");
      expect(refused.output).toContain("This package is blocked.");
      expect(refused.summary).toContain(`| ${A} | 1.1.0 | failed |`);
    }
  }, 60_000);

  test("an error of npm, or no answer, at the first look stops everything", async () => {
    const error = before();
    error.trouble = (_, path) =>
      path === `${B}/3.0.1` ? new Response("", { status: 503 }) : undefined;
    const silent = before();
    silent.trouble = (_, path) =>
      path === `${B}/3.0.1` ? new Promise(() => {}) : undefined;
    // It begins to answer, and stops halfway.
    const half = before();
    half.trouble = (_, path) =>
      path === `${B}/3.0.1`
        ? new Response(
            new ReadableStream({
              start: (stream) => stream.enqueue("{"),
            }),
          )
        : undefined;
    const [one, two, three] = await Promise.all([
      release(error, packed(CHAIN)).done,
      release(silent, packed(CHAIN), { limit: 1_000 }).done,
      release(half, packed(CHAIN), { limit: 1_000 }).done,
    ]);
    expect([one.code, two.code, three.code]).toEqual([1, 1, 1]);
    expect(one.output).toContain("npm answered 503");
    expect(two.output).toContain("aborted");
    expect(three.output).toContain("aborted");
    for (const { uploads } of [error, silent, half])
      expect(uploads).toEqual([]);
  }, 60_000);

  test("an error of npm while waiting does not stop the release", async () => {
    const registry = before();
    let errors = 0;
    registry.trouble = (_, path) =>
      registry.uploads.length > 0 && path === `${A}/1.1.0` && errors++ < 3
        ? new Response("", { status: 500 })
        : undefined;
    const { code } = await release(registry, packed(CHAIN)).done;
    expect(errors).toBeGreaterThan(3);
    expect(code).toBe(0);
  }, 60_000);

  test("a refused upload stops the release and is not taken for a success", async () => {
    const registry = before();
    // The words are right, but they are about another version.
    registry.trouble = (method, path) =>
      method === "PUT" && path === A
        ? Response.json(
            {
              error:
                "You cannot publish over the previously published versions: 1.0.0.",
            },
            { status: 403 },
          )
        : undefined;
    const { code, output, summary } = await release(registry, packed(CHAIN))
      .done;
    expect(code).toBe(1);
    expect(output).toContain("npm error 403 403 Forbidden - PUT");
    expect(output).toContain("npm refused an upload");
    expect(summary).toContain(`| ${A} | 1.1.0 | failed |`);
    expect(registry.uploads).toEqual([]);
  }, 60_000);

  test("says why npm does not accept the workflow", async () => {
    const registry = before();
    registry.trouble = (method) =>
      method === "POST"
        ? Response.json(
            { message: "OIDC token exchange error - package not found" },
            { status: 404 },
          )
        : undefined;
    const { code, output } = await release(registry, packed(CHAIN)).done;
    expect(code).toBe(1);
    expect(output).toContain("OIDC token exchange error - package not found");
    expect(output).not.toContain("short-lived");
    expect(registry.uploads).toEqual([]);
  }, 60_000);
});

test("the general advice is to start again, but not without provenance", () => {
  expect(explain(new Error("No."))).toBe(
    "STOPPED: No.\nA new release goes on from here: nothing is uploaded twice.",
  );
});

test("the last install runs no install scripts, and sees a wrong version", () => {
  const folder = mkdtempSync(join(TMP, "install-"));
  const words = join(folder, "words");
  // Stands in for npm and Bun: notes how it was called, and installs version 1.1.0.
  for (const tool of ["npm", "bun"])
    writeFileSync(
      join(folder, tool),
      `#!/bin/sh\necho "$0 $*" >> "${words}"\nmkdir -p "node_modules/${A}"\necho '{ "version": "1.1.0" }' > "node_modules/${A}/package.json"\n`,
      { mode: 0o755 },
    );
  const script = `
    import { install } from ${JSON.stringify(join(import.meta.dir, "install.ts"))};
    const found = ["npm", "bun"].flatMap((tool) =>
      ["1.1.0", "1.2.0"].map((version) => install(tool, [{ name: "${A}", version }])));
    console.log(JSON.stringify(found));`;
  const output = execFileSync("node", ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { PATH: `${folder}:${process.env.PATH}`, TMPDIR: folder },
  });
  const wrong = [`${A}: 1.1.0`];
  expect(JSON.parse(output)).toEqual([[], wrong, [], wrong]);
  const calls = readFileSync(words, "utf8").trim().split("\n");
  expect(calls).toHaveLength(4);
  for (const call of calls) {
    expect(call).toStartWith(`${folder}/`);
    expect(call).toContain(" --ignore-scripts ");
  }
});

test("a run that takes too long is ended, and its npm too", async () => {
  const folder = mkdtempSync(join(TMP, "npm-"));
  const note = join(folder, "pid");
  // Stands in for an npm that never ends.
  writeFileSync(
    join(folder, "npm"),
    `#!/bin/sh\necho $$ > "${note}"\nexec sleep 90\n`,
    { mode: 0o755 },
  );
  const path = `${folder}:${process.env.PATH}`;
  const files = packed([[A, "1.1.0"]]);
  const run = await release(before(), files, {}, path, 3_000).done;
  expect(run.code).toBe(null);
  const npm = Number(readFileSync(note, "utf8"));
  expect(npm).toBeGreaterThan(1);
  // Signal 0 only asks whether it is there. The system needs a moment to clear it away.
  const isThere = (): boolean => {
    try {
      return process.kill(npm, 0);
    } catch {
      return false;
    }
  };
  for (let left = 100; left > 0 && isThere(); left -= 1) await Bun.sleep(20);
  expect(isThere()).toBe(false);
}, 60_000);

test("a circle of needs is an error", () => {
  const circle = new Map([
    [A, [B]],
    [B, [A]],
  ]);
  expect(() => groupsOf(circle)).toThrow("circle");
});

test("only npm's exact answer counts as `it is there already`", () => {
  const item = { name: A, version: "1.1.0" } as Release;
  const npm = "https://registry.npmjs.org";
  const put = `PUT ${npm}/@caisson-sh%2fa -`;
  const words =
    "You cannot publish over the previously published versions: 1.1.0.";
  // What npm 11.21.3 prints for the three forms, with some of the lines around them.
  const own = `npm error ${words}`;
  const published = `npm error code E403
npm error 403 403 Forbidden - ${put} ${words}
npm error 403 In most cases, you or one of your dependencies are requesting a package version that is forbidden by your security policy, or on a server you do not have access to.`;
  const staged = `npm error code E409
npm error 409 Conflict - ${put} Cannot publish over previously staged version "1.1.0".`;
  const isThere = (answer: string): boolean =>
    hasItAlready(
      `npm verbose statusCode 409\n${answer}\nnpm verbose exit 1\nnpm error A complete log of this run can be found in: /x/y.log\n`,
      item,
      npm,
    );
  for (const answer of [own, published, staged]) {
    expect(isThere(answer)).toBe(true);
    expect(isThere(`${answer} Blocked.`)).toBe(false);
    expect(isThere(`${answer}\nnpm error Blocked.`)).toBe(false);
    expect(isThere(`npm error Blocked.\n${answer}`)).toBe(false);
    expect(isThere(answer.replaceAll("1.1.0", "1.1.01"))).toBe(false);
    expect(isThere(answer.replaceAll("npm error", "npm http"))).toBe(false);
  }
  expect(isThere(published.replace("403 403 Forbidden", "500 Error"))).toBe(
    false,
  );
  expect(isThere("")).toBe(false);
});
