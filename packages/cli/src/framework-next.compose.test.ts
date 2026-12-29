// The generated Next.js starter is not just golden-fixtured (generate.test.ts) — it is actually
// written to disk and typechecked with `tsc --noEmit` against REAL Next/React/pg/
// @caisson-sh/* packages (the generator composition-test lineage). The run dir sits under
// `packages/cli/dist/` (gitignored) so Node/tsc module resolution walks UP to THIS
// package's own `node_modules` — which is why `next`/`react`/`react-dom`/`pg`/the seven
// base-substrate `@caisson-sh/*` packages this template wires are real `devDependencies` of
// `@caisson-sh/cli` (turbo's `test: { dependsOn: ["^build"] }` builds their `dist/` first).
import { afterEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRegistryIndex } from "@caisson-sh/registry-schema";
import { generate } from "./generate.ts";
import { createFileSetWriter } from "./writer.ts";

const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const RUN_PARENT = join(import.meta.dir, "..", "dist");

function execFileAsync(
  cmd: string,
  args: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileCb(cmd, args, { cwd }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`${error.message}\n${stdout}\n${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

const manifest = (id: string, version: string) => ({
  id,
  version,
  license: "Apache-2.0" as const,
  dependencies: [] as never[],
  stability: "alpha" as const,
  description: "x",
});
const version = (v: string, id: string) => ({
  version: v,
  manifest: manifest(id, v),
  publishedAt: "2026-06-27T00:00:00.000Z",
  gateAttestation: "ci@x",
});

const INDEX = loadRegistryIndex({
  schemaVersion: 1,
  modules: [
    {
      id: "@caisson-sh/field-crypto",
      latest: "0.1.0",
      versions: [version("0.1.0", "@caisson-sh/field-crypto")],
    },
  ],
});

const SELECTION = {
  projectName: "acme-next-app",
  modules: [{ id: "@caisson-sh/field-crypto", version: "0.1.0" }],
  framework: "next",
} as const;

let runDir: string | undefined;

afterEach(async () => {
  if (runDir !== undefined) {
    await rm(runDir, { recursive: true, force: true });
    runDir = undefined;
  }
});

describe("framework=next — exit gate: the generated app typechecks for real", () => {
  test("tsc --noEmit passes against the fully-generated tree", async () => {
    await mkdir(RUN_PARENT, { recursive: true });
    runDir = await mkdtemp(join(RUN_PARENT, ".next-template-run-"));

    const { files } = generate(INDEX, SELECTION);
    const write = createFileSetWriter();
    await write(runDir, files);

    const tsc = join(REPO_ROOT, "node_modules", ".bin", "tsc");
    await execFileAsync(tsc, ["--noEmit", "-p", "tsconfig.json"], runDir);
  }, 60_000);
});

test("the generated verification job sends a supported email through Resend", async () => {
  await mkdir(RUN_PARENT, { recursive: true });
  runDir = await mkdtemp(join(RUN_PARENT, ".next-template-run-"));
  await createFileSetWriter()(runDir, generate(INDEX, SELECTION).files);
  const originalFetch = globalThis.fetch;
  const previousKey = process.env.RESEND_API_KEY;
  const previousFrom = process.env.RESEND_FROM;
  const deliveries: unknown[] = [];
  process.env.RESEND_API_KEY = "fixture";
  process.env.RESEND_FROM = "sender@example.test";
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    deliveries.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const { queue } = (await import(join(runDir, "src/lib/jobs.ts"))) as {
      queue: { enqueue(name: string, payload: unknown): Promise<void> };
    };
    const url = "https://example.test/verify?token=fixture";
    await queue.enqueue("send-verification-email", {
      to: "recipient@example.test",
      url,
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      to: "recipient@example.test",
      text: expect.stringContaining(url),
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
    if (previousFrom === undefined) delete process.env.RESEND_FROM;
    else process.env.RESEND_FROM = previousFrom;
  }
});
