import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DEFAULT_ONNX_MODEL } from "./model.ts";
import { OnnxEmbeddingBackend } from "./onnx-backend.ts";
import type { OnnxBackendConfig } from "./onnx-backend.ts";

const modelFile = "onnx/model.onnx";
const modelUrl = `https://models.example.test/test/embedding/resolve/fixture/${modelFile}`;
const modelBytes = "fixture model bytes";
const pin = createHash("sha256").update(modelBytes).digest("hex");
const wrongPin = "0".repeat(64);
const configBytes = "{}";
const configPin = createHash("sha256").update(configBytes).digest("hex");
const env = {
  fetch: async (..._args: Parameters<typeof fetch>): Promise<Response> => {
    throw new Error("unexpected unguarded runtime fetch");
  },
  allowLocalModels: true,
  useFS: true,
};
const pipeline = mock(
  async (
    _task: string,
    path: string,
    options: { local_files_only: boolean },
  ) => {
    if (isAbsolute(path)) {
      expect(options.local_files_only).toBe(true);
      expect(await readFile(join(path, modelFile), "utf8")).toBe(modelBytes);
    } else if (!options.local_files_only) {
      await env.fetch(modelUrl, { redirect: "follow" });
    }
    return async () => ({ data: [1] });
  },
);

mock.module("@huggingface/transformers", () => ({ env, pipeline }));

const temporary: string[] = [];
afterEach(async () => {
  pipeline.mockClear();
  await Promise.all(
    temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function config(): Promise<OnnxBackendConfig> {
  const cacheDir = await mkdtemp(join(tmpdir(), "onnx-test-"));
  temporary.push(cacheDir);
  await writeFile(join(cacheDir, `sha256-${configPin}`), configBytes);
  return {
    modelId: "test/embedding",
    modelHost: "models.example.test",
    revision: "fixture",
    cacheDir,
    dim: 1,
    integrity: { [modelFile]: pin, "config.json": configPin },
  };
}

function interceptFetch(
  fn: (...args: Parameters<typeof fetch>) => Promise<Response>,
) {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fn, { preconnect: globalThis.fetch.preconnect }),
  );
}

test("the default model follows a relative hop and its allowlisted download host", async () => {
  const cfg = { ...(await config()), ...DEFAULT_ONNX_MODEL, dim: 1 };
  const resolved = new URL(
    `https://huggingface.co/${cfg.modelId}/resolve/main/${modelFile}`,
  );
  const sameHost = new URL("/api/resolve-cache/pinned", resolved);
  const cdn = new URL("https://us.aws.cdn.hf.co/pinned");
  const fetch = interceptFetch(async (input, init) => {
    const href = String(input);
    if (href === cdn.href) return new Response(modelBytes);
    if (init?.redirect !== "manual") throw new Error("redirect not handled");
    if (href === resolved.href) {
      return new Response(null, {
        status: 307,
        headers: { location: sameHost.pathname },
      });
    }
    expect(href).toBe(sameHost.href);
    return Response.redirect(cdn.href, 302);
  });
  try {
    expect(await new OnnxEmbeddingBackend(cfg).embed("input")).toEqual(
      Float32Array.of(1),
    );
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      resolved.href,
      sameHost.href,
      cdn.href,
    ]);
  } finally {
    fetch.mockRestore();
  }
});

test.each([
  "https://unlisted.example.test/pinned",
  "http://huggingface.co/pinned",
])(
  "blocks a redirect outside the model egress policy: %s",
  async (location) => {
    const cfg = { ...(await config()), ...DEFAULT_ONNX_MODEL, dim: 1 };
    const fetch = interceptFetch(async () => Response.redirect(location, 302));
    try {
      await expect(
        new OnnxEmbeddingBackend(cfg).embed("input"),
      ).rejects.toThrow("egress blocked");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  },
);

test("a stalled response body times out and a subsequent load can retry", async () => {
  const cfg = { ...(await config()), timeoutMs: 30 };
  const fetch = interceptFetch(
    async (_, init) =>
      new Response(
        new ReadableStream({
          start(stream) {
            const fallback = setTimeout(() => stream.close(), 250);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(fallback);
                stream.error(new Error("download aborted"));
              },
              { once: true },
            );
          },
        }),
      ),
  );
  const backend = new OnnxEmbeddingBackend(cfg);
  try {
    await expect(backend.embed("stall")).rejects.toThrow(
      "model download timed out",
    );
    fetch.mockImplementation(
      Object.assign(async () => new Response(modelBytes), {
        preconnect: globalThis.fetch.preconnect,
      }),
    );
    await expect(backend.embed("retry")).resolves.toEqual(Float32Array.of(1));
  } finally {
    fetch.mockRestore();
  }
});

test("a wrong digest under a relative asset path blocks the load", async () => {
  const cfg = await config();
  const fetch = interceptFetch(async () => new Response(modelBytes));
  try {
    const backend = new OnnxEmbeddingBackend({
      ...cfg,
      integrity: { ...cfg.integrity, [modelFile]: wrongPin },
    });
    await expect(backend.embed("input")).rejects.toThrow(
      "integrity hash mismatch",
    );
    expect(pipeline).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("an offline legacy cache hit is verified before it reaches the runtime", async () => {
  const cfg = await config();
  const modelDir = join(cfg.cacheDir, "test", "embedding", "fixture", "onnx");
  await mkdir(modelDir, { recursive: true });
  const modelPath = join(modelDir, "model.onnx");
  await writeFile(modelPath, "tampered fixture");
  const backend = new OnnxEmbeddingBackend({ ...cfg, offline: true });
  const fetch = interceptFetch(async () => {
    throw new Error("unexpected network call");
  });
  try {
    await expect(backend.embed("input")).rejects.toThrow(
      "integrity hash mismatch",
    );
    expect(pipeline).not.toHaveBeenCalled();
    await writeFile(modelPath, modelBytes);
    expect(await backend.embed("retry")).toEqual(Float32Array.of(1));
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("warming the cache does not let an unpinned or tampered model load", async () => {
  const cfg = await config();
  const fetch = interceptFetch(async () => new Response(modelBytes));
  try {
    expect(await new OnnxEmbeddingBackend(cfg).embed("fetch")).toEqual(
      Float32Array.of(1),
    );
    await expect(
      new OnnxEmbeddingBackend({ ...cfg, offline: true }).embed("cached"),
    ).resolves.toEqual(Float32Array.of(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    await writeFile(join(cfg.cacheDir, `sha256-${pin}`), "tampered fixture");
    await expect(
      new OnnxEmbeddingBackend({ ...cfg, offline: true }).embed("tampered"),
    ).rejects.toThrow("integrity hash mismatch");
    await expect(
      new OnnxEmbeddingBackend(cfg).embed("refetch"),
    ).resolves.toEqual(Float32Array.of(1));
    expect(await readFile(join(cfg.cacheDir, `sha256-${pin}`), "utf8")).toBe(
      modelBytes,
    );
    await expect(
      new OnnxEmbeddingBackend({
        ...cfg,
        offline: true,
        integrity: { "different/model.onnx": pin, "config.json": configPin },
      }).embed("not pinned"),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

test("manifest paths are relative model assets and must include an ONNX model", async () => {
  const cfg = await config();
  expect(
    () =>
      new OnnxEmbeddingBackend({
        ...cfg,
        integrity: { "../model.onnx": pin, "config.json": configPin },
      }),
  ).toThrow("relative model path");
  expect(
    () =>
      new OnnxEmbeddingBackend({ ...cfg, integrity: { "config.json": pin } }),
  ).toThrow("an ONNX model pin");
  expect(
    () => new OnnxEmbeddingBackend({ ...cfg, integrity: { [modelFile]: pin } }),
  ).toThrow("a config.json pin is required");
});
