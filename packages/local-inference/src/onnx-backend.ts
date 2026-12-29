// Stage verified model assets before invoking the optional Transformers.js runtime.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  InternalError,
  ValidationError,
  fetchWithTimeout,
  safeEqualFixed,
} from "@caisson-sh/kernel/node";
import {
  type EgressGuard,
  createEgressGuard,
  localOnlyPolicy,
} from "@caisson-sh/local-privacy";
import type {
  CompletionRequest,
  CompletionResult,
  InferenceBackend,
} from "./backend.ts";

interface TransformersModule {
  readonly env: {
    allowLocalModels: boolean;
    useFS: boolean;
    useBrowserCache: boolean;
    useCustomCache: boolean;
    experimental_useCrossOriginStorage?: boolean;
  };
  pipeline(
    task: "feature-extraction",
    model: string,
    opts: { cache_dir: string; local_files_only: true },
  ): Promise<FeatureExtractor>;
}

type FeatureExtractor = (
  text: string,
  opts: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

// Keep the optional native runtime out of the TypeScript resolution graph.
const TRANSFORMERS_MODULE = "@huggingface/transformers";
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface OnnxBackendConfig {
  /** Hub model id, e.g. `Xenova/all-MiniLM-L6-v2`. */
  modelId: string;
  /** Model revision used to download files. */
  revision: string;
  /** Embedding width, which must match the configured vector store. */
  dim: number;
  /** The HTTPS model origin, also permitted as a download redirect target. */
  modelHost: string;
  /** Additional HTTPS hosts permitted as download redirect targets. */
  downloadHosts?: readonly string[];
  /** Directory for the verified download cache or pre-seeded offline assets. */
  cacheDir: string;
  /** SHA-256 manifest keyed by exact model-relative path, including every required asset. */
  integrity: Readonly<Record<string, string>>;
  /** Require all verified assets to be present in the local cache. */
  offline?: boolean;
  /** Deadline for each complete asset download, including redirects. Defaults to 120 seconds. */
  timeoutMs?: number;
}

type ResolvedConfig = Required<OnnxBackendConfig>;

function isRelativeModelPath(path: string): boolean {
  return (
    path.length <= 1024 &&
    path
      .split("/")
      .every(
        (segment) =>
          /^[A-Za-z0-9._-]+$/.test(segment) &&
          segment !== "." &&
          segment !== "..",
      )
  );
}

function resolveConfig(config: OnnxBackendConfig): ResolvedConfig {
  const fail = (path: string, msg: string): never => {
    throw new ValidationError(`invalid onnx backend config: ${msg}`, { path });
  };
  if (!isRelativeModelPath(config.modelId))
    fail("modelId", "must be a relative model path");
  if (!isRelativeModelPath(config.revision))
    fail("revision", "must be a relative model path");
  if (config.modelHost.trim() === "") fail("modelHost", "must be non-empty");
  if (config.cacheDir.trim() === "") fail("cacheDir", "must be non-empty");
  if (!Number.isInteger(config.dim) || config.dim <= 0)
    fail("dim", "must be a positive integer");

  const entries = Object.entries(config.integrity ?? {});
  if (!entries.some(([file]) => file.endsWith(".onnx"))) {
    fail("integrity", "an ONNX model pin is required");
  }
  if (!Object.hasOwn(config.integrity, "config.json")) {
    fail("integrity", "a config.json pin is required");
  }
  for (const [file, pin] of entries) {
    if (!isRelativeModelPath(file))
      fail("integrity", "each asset must be a relative model path");
    if (typeof pin !== "string" || !SHA256_HEX.test(pin)) {
      fail(
        `integrity.${file}`,
        "must be a 64-char lowercase SHA-256 hex digest",
      );
    }
  }
  const timeoutMs = config.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    fail("timeoutMs", "must be a positive integer");
  }
  return {
    ...config,
    integrity: Object.fromEntries(entries),
    offline: config.offline ?? false,
    downloadHosts: [...(config.downloadHosts ?? [])],
    timeoutMs,
  };
}

/** Resolve entries inside the configured cache, including existing Transformers caches. */
async function readCachedFile(
  directory: string,
  file: string,
): Promise<Uint8Array | undefined> {
  try {
    const path = await realpath(join(directory, file));
    const inside = relative(directory, path);
    if (
      inside === ".." ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)
    ) {
      throw new ValidationError(
        "model cache entry resolves outside the cache directory",
        { file },
      );
    }
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function saveCachedFile(
  directory: string,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  const pending = join(directory, `.caisson-download-${randomUUID()}`);
  try {
    await writeFile(pending, bytes, { mode: 0o600, flag: "wx" });
    await rename(pending, join(directory, key));
  } finally {
    await rm(pending, { force: true });
  }
}

/** A lazy on-device embedding pipeline over a verified model snapshot. */
export class OnnxEmbeddingBackend implements InferenceBackend {
  readonly model: string;
  readonly dim: number;
  readonly #config: ResolvedConfig;
  readonly #guard: EgressGuard;
  #extractor: Promise<FeatureExtractor> | undefined;

  constructor(config: OnnxBackendConfig) {
    this.#config = resolveConfig(config);
    this.model = `${this.#config.modelId}@${this.#config.revision}`;
    this.dim = this.#config.dim;
    this.#guard = createEgressGuard(
      localOnlyPolicy(
        [this.#config.modelHost, ...this.#config.downloadHosts].map((host) => ({
          host,
          kind: "model-fetch",
        })),
      ),
    );
  }

  async embed(text: string): Promise<Float32Array> {
    const extractor = await this.#load();
    const output = await extractor(text, { pooling: "mean", normalize: true });
    const vec = Float32Array.from(output.data);
    if (vec.length !== this.dim) {
      throw new InternalError(
        "onnx embedding width does not match the locked dim",
        {
          expected: this.dim,
          received: vec.length,
          model: this.model,
        },
      );
    }
    return vec;
  }

  complete(_req: CompletionRequest): Promise<CompletionResult> {
    return Promise.reject(
      new InternalError(
        "the onnx embedding backend does not generate completions; wire a completion backend (the rented-inference seam)",
        { model: this.model },
      ),
    );
  }

  #load(): Promise<FeatureExtractor> {
    this.#extractor ??= this.#loadVerified().catch((error: unknown) => {
      this.#extractor = undefined;
      throw error;
    });
    return this.#extractor;
  }

  async #loadVerified(): Promise<FeatureExtractor> {
    const { cacheDir, integrity, offline } = this.#config;
    if (!offline) await mkdir(cacheDir, { recursive: true });
    const cache = await realpath(cacheDir);
    const stage = await mkdtemp(join(tmpdir(), "caisson-verified-onnx-"));
    try {
      for (const [file, pin] of Object.entries(integrity)) {
        await this.#stageFile(cache, stage, file, pin);
      }

      // A custom cache can substitute files outside the verified snapshot.
      const mod = (await import(TRANSFORMERS_MODULE)) as TransformersModule;
      if (
        !mod.env.useFS ||
        !mod.env.allowLocalModels ||
        mod.env.useBrowserCache ||
        mod.env.useCustomCache ||
        mod.env.experimental_useCrossOriginStorage
      ) {
        throw new ValidationError(
          "ONNX loading requires local filesystem access without shared runtime caches",
        );
      }
      return await mod.pipeline("feature-extraction", stage, {
        cache_dir: stage,
        local_files_only: true,
      });
    } finally {
      await rm(stage, { force: true, recursive: true });
    }
  }

  async #stageFile(
    cache: string,
    stage: string,
    file: string,
    pin: string,
  ): Promise<void> {
    const { modelId, revision } = this.#config;
    const key = `sha256-${pin}`;
    const legacy =
      revision === "main" ? join(modelId, file) : join(modelId, revision, file);
    const cached =
      (await readCachedFile(cache, key)) ??
      (await readCachedFile(cache, legacy));
    const matchesPin = (bytes: Uint8Array): boolean =>
      safeEqualFixed(createHash("sha256").update(bytes).digest("hex"), pin);
    const reusable = cached !== undefined && matchesPin(cached);
    if (cached !== undefined && !reusable && this.#config.offline) {
      throw new InternalError("model asset integrity hash mismatch", { file });
    }
    const bytes = reusable ? cached : await this.#download(file);
    if (!reusable && !matchesPin(bytes)) {
      throw new InternalError("model asset integrity hash mismatch", { file });
    }

    const dest = join(stage, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { mode: 0o600, flag: "wx" });
    if (!reusable) await saveCachedFile(cache, key, bytes);
  }

  async #download(file: string): Promise<Uint8Array> {
    const { modelHost, modelId, revision, offline, timeoutMs } = this.#config;
    if (offline)
      throw new InternalError(
        "pinned model asset is missing from the offline cache",
        { file },
      );
    const path = `https://${modelHost}/${modelId}/resolve/${encodeURIComponent(revision)}/${file}`;
    let url = this.#guard.assertAllowedFor(path, "model-fetch");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      for (let hops = 0; ; hops += 1) {
        if (url.username !== "" || url.password !== "" || url.port !== "") {
          throw new ValidationError(
            "model download URL must use the default HTTPS port and no credentials",
          );
        }
        const response = await fetchWithTimeout(
          url,
          {
            redirect: "manual",
            credentials: "omit",
            signal: controller.signal,
          },
          { timeoutMs },
        );
        if (response.ok) return new Uint8Array(await response.arrayBuffer());
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
          throw new InternalError("pinned model download failed", {
            file,
            status: response.status,
          });
        }
        if (hops === 5)
          throw new InternalError("model download redirect limit exceeded", {
            file,
          });
        url = this.#guard.assertAllowedFor(
          new URL(location, url),
          "model-fetch",
        );
      }
    } catch (error) {
      if (controller.signal.aborted)
        throw new InternalError("model download timed out", { file });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
