// Supply a trusted SHA-256 manifest and a pre-seeded model cache to run the native proof offline.
import { expect, test } from "bun:test";
import { z } from "zod";
import {
  DEFAULT_ONNX_MODEL,
  EMBEDDING_DIM,
  OnnxEmbeddingBackend,
} from "../src/index.ts";

const cacheDir = process.env.CAISSON_ONNX_CACHE;
const manifest = process.env.CAISSON_ONNX_MANIFEST;
const optedIn = Boolean(process.env.CAISSON_ONNX_LIVE);

test.skipIf(!optedIn)(
  "loads a pinned, pre-seeded ONNX model without egress",
  async () => {
    if (!cacheDir || !manifest) {
      throw new Error(
        "Set CAISSON_ONNX_CACHE and CAISSON_ONNX_MANIFEST to run the native ONNX proof",
      );
    }
    const integrity = z
      .record(z.string(), z.string())
      .parse(await Bun.file(manifest).json());
    const backend = new OnnxEmbeddingBackend({
      ...DEFAULT_ONNX_MODEL,
      cacheDir,
      integrity,
      offline: true,
    });

    const vector = await backend.embed("offline embedding fixture");
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(EMBEDDING_DIM);
    const norm = Math.hypot(...vector);
    expect(Math.abs(norm - 1)).toBeLessThan(0.05);
  },
  300_000,
);
