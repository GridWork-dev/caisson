// src/anchor-rekor.test.ts — the Rekor v1.1 leg, verified HERMETICALLY against committed fixtures
// (parsing, offline verification, shard rotation). ZERO live TUF/Rekor fetch: the golden
// `TransparencyLogEntry` + pinned `trusted_root.json` were captured once.
//
// The sample anchor bytes are reconstructed byte-identically to the recorded submission (a fixed
// object literal) so the `SHA-512(anchorBytes)` leaf-digest binding is exercised for real.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rekorEntryToReceipt, verifyRekorReceipt } from "./anchor-rekor.ts";
import type { TransparencyReceipt } from "./anchor-transparency.ts";

const FIX = join(import.meta.dir, "__fixtures__", "rekor-v2");
const readFixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIX, name), "utf8"));

// The fixture stores the long base64 field as short lines; join them back into the recorded value.
const goldenEntry = (): unknown => {
  const entry = readFixture("golden-entry.json") as {
    canonicalizedBody: string[];
  };
  return { ...entry, canonicalizedBody: entry.canonicalizedBody.join("") };
};
const trustedRoot = (): unknown => readFixture("trusted_root.json");

/** The EXACT sample anchor bytes submitted for the fixture (hashes only, no PII). */
const SAMPLE_ANCHOR = new TextEncoder().encode(
  JSON.stringify({
    length: 42,
    tipHash: "a".repeat(64),
    genesisHash: "b".repeat(64),
  }),
);

function goldenReceipt(): TransparencyReceipt {
  return rekorEntryToReceipt(goldenEntry(), trustedRoot());
}

describe("rekorEntryToReceipt (parse)", () => {
  test("builds a self-contained receipt from the golden entry + trusted_root", () => {
    const r = goldenReceipt();
    expect(r.algorithm).toBe("rekor-v2-hashedrekord");
    expect(r.origin).toBe("log2025-1.rekor.sigstore.dev");
    expect(r.logKeyDetails).toBe("PKIX_ED25519");
    expect(r.logPublicKey.length).toBeGreaterThan(0); // snapshotted from trusted_root
    expect(r.inclusionHashes.length).toBeGreaterThan(0);
    expect(r.logIndex).toMatch(/^\d+$/);
  });

  test("fails closed when the trusted_root has no matching shard key", () => {
    const emptyRoot = {
      tlogs: [
        {
          logId: { keyId: "AAAA" },
          publicKey: { rawBytes: "AA==", keyDetails: "PKIX_ED25519" },
        },
      ],
    };
    expect(() => rekorEntryToReceipt(goldenEntry(), emptyRoot)).toThrow();
  });
});

describe("verifyRekorReceipt (offline verify)", () => {
  test("verifies the golden receipt against the current anchor bytes — zero network", () => {
    const result = verifyRekorReceipt(
      goldenReceipt(),
      SAMPLE_ANCHOR,
      trustedRoot(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.logIndex).toMatch(/^\d+$/);
  });

  test("fails closed on a digest mismatch (wrong anchor bytes)", () => {
    const result = verifyRekorReceipt(
      goldenReceipt(),
      new TextEncoder().encode("different-anchor"),
      trustedRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("digest");
  });

  test("fails closed on a tampered inclusion-proof hash", () => {
    const r = goldenReceipt();
    const flipped: TransparencyReceipt = {
      ...r,
      inclusionHashes: [
        Buffer.from(new Uint8Array(32).fill(9)).toString("base64"),
        ...r.inclusionHashes.slice(1),
      ],
    };
    const result = verifyRekorReceipt(flipped, SAMPLE_ANCHOR, trustedRoot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("inclusion proof");
  });

  test("fails closed on a tampered checkpoint root", () => {
    const r = goldenReceipt();
    // Rewrite the base64 rootHash line with a different 32-byte value; the note signature no longer verifies.
    const badRoot = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
    const lines = r.checkpoint.split("\n");
    lines[2] = badRoot;
    const result = verifyRekorReceipt(
      { ...r, checkpoint: lines.join("\n") },
      SAMPLE_ANCHOR,
      trustedRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("checkpoint signature");
  });

  test("fails closed on a wrong-origin checkpoint", () => {
    const r = goldenReceipt();
    const result = verifyRekorReceipt(
      { ...r, origin: "evil.example.com" },
      SAMPLE_ANCHOR,
      trustedRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("origin");
  });
});

const sha256 = (...chunks: Uint8Array[]): Buffer =>
  createHash("sha256").update(Buffer.concat(chunks)).digest();

/** A receipt from a log the test runs itself, and the TrustedRoot that names that log. */
function selfMadeReceipt(options?: {
  readonly logId?: string;
  /** For a two-leaf tree: the sibling of leaf 0, and whether the receipt lists it. */
  readonly sibling?: Uint8Array;
  readonly listSibling?: boolean;
}): { receipt: TransparencyReceipt; root: unknown } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const origin = "log2025-1.rekor.sigstore.dev";
  const logId = options?.logId ?? Buffer.alloc(32, 1).toString("base64");
  const digest = createHash("sha512").update(SAMPLE_ANCHOR).digest("base64");
  const leaf = Buffer.from(
    JSON.stringify({
      spec: {
        hashedRekordV002: { data: { algorithm: "SHA2_512", digest } },
      },
    }),
  );
  const leafHash = sha256(Uint8Array.of(0), leaf);
  const { sibling } = options ?? {};
  const listed = sibling !== undefined && options?.listSibling !== false;
  const treeRoot =
    listed && sibling !== undefined
      ? sha256(Uint8Array.of(1), leafHash, sibling)
      : leafHash;
  const body = `${origin}\n${sibling === undefined ? 1 : 2}\n${treeRoot.toString("base64")}\n`;
  const keyHash = sha256(
    Buffer.from(`${origin}\n`),
    Uint8Array.of(1),
    spki.subarray(-32),
  ).subarray(0, 4);
  const note = Buffer.concat([
    keyHash,
    sign(null, Buffer.from(body), privateKey),
  ]).toString("base64");
  const logPublicKey = spki.toString("base64");
  return {
    receipt: {
      algorithm: "rekor-v2-hashedrekord",
      origin,
      checkpoint: `${body}\n— ${origin} ${note}\n`,
      logKeyDetails: "PKIX_ED25519",
      logPublicKey,
      logId,
      logIndex: "0",
      inclusionHashes:
        listed && sibling !== undefined
          ? [Buffer.from(sibling).toString("base64")]
          : [],
      canonicalizedBody: leaf.toString("base64"),
    },
    root: {
      tlogs: [
        {
          logId: { keyId: logId },
          publicKey: { rawBytes: logPublicKey, keyDetails: "PKIX_ED25519" },
        },
      ],
    },
  };
}

describe("the trusted log entry is taken at its word", () => {
  /** The verdict on a receipt of a log the test runs, whose entry in the TrustedRoot has `fields`. */
  const verdict = (
    fields: { baseUrl?: string; validFor?: { start?: string; end?: string } },
    receiptFields: Partial<TransparencyReceipt> = {},
  ): ReturnType<typeof verifyRekorReceipt> => {
    const { receipt, root } = selfMadeReceipt();
    const [log] = (root as { tlogs: { publicKey: object }[] }).tlogs;
    return verifyRekorReceipt({ ...receipt, ...receiptFields }, SAMPLE_ANCHOR, {
      tlogs: [
        {
          ...log,
          ...(fields.baseUrl === undefined ? {} : { baseUrl: fields.baseUrl }),
          publicKey: { ...log?.publicKey, validFor: fields.validFor },
        },
      ],
    });
  };

  test("a checkpoint has to carry the name of the log", () => {
    for (const baseUrl of [
      "https://log2025-1.rekor.sigstore.dev",
      "https://log2025-1.rekor.sigstore.dev/",
    ]) {
      expect(verdict({ baseUrl }).ok).toBe(true);
    }
    expect(verdict({ baseUrl: "https://other.example" })).toEqual({
      ok: false,
      reason: "checkpoint origin is not the log named in trustedRoot",
    });
  });

  test("a key that is not valid yet, or never was, verifies nothing; a retired one still does", () => {
    const [past, later, future] = ["2020-01-01", "2021-01-01", "2999-01-01"];
    expect(verdict({ validFor: { start: past } }).ok).toBe(true);
    expect(verdict({ validFor: { start: past, end: later } }).ok).toBe(true);
    for (const validFor of [
      { start: future },
      { start: later, end: past },
      { start: "soon" },
      { end: "never" },
    ]) {
      expect(verdict({ validFor })).toEqual({
        ok: false,
        reason: "the trusted log key is not valid yet, or never was",
      });
    }
  });

  test("a log index that is no whole number is a refusal, not an exception", () => {
    for (const logIndex of ["-1", "1.5", "not-a-number", ""]) {
      expect(verdict({}, { logIndex })).toEqual({
        ok: false,
        reason: "log index is not a whole number",
      });
    }
  });
});

describe("the log key comes from the caller, never from the receipt", () => {
  test("a receipt signed with the forger's own key is refused", () => {
    const unknownLog = selfMadeReceipt();
    expect(
      verifyRekorReceipt(unknownLog.receipt, SAMPLE_ANCHOR, trustedRoot()),
    ).toEqual({
      ok: false,
      reason: "trustedRoot has no usable key for the log in the receipt",
    });
    const borrowedId = selfMadeReceipt({ logId: goldenReceipt().logId });
    expect(
      verifyRekorReceipt(borrowedId.receipt, SAMPLE_ANCHOR, trustedRoot()),
    ).toEqual({ ok: false, reason: "no matching log checkpoint signature" });
    // The same receipt is fine for someone who does trust that log.
    expect(
      verifyRekorReceipt(unknownLog.receipt, SAMPLE_ANCHOR, unknownLog.root),
    ).toEqual({ ok: true, logIndex: "0" });
  });

  test("without a usable trustedRoot nothing verifies, not even a genuine receipt", () => {
    for (const root of [undefined, null, {}, { tlogs: [] }, "root"]) {
      const result = verifyRekorReceipt(goldenReceipt(), SAMPLE_ANCHOR, root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("trustedRoot");
    }
  });

  test("an inclusion proof that is too short, or has a node of another size, is refused", () => {
    const verdict = (made: ReturnType<typeof selfMadeReceipt>): boolean =>
      verifyRekorReceipt(made.receipt, SAMPLE_ANCHOR, made.root).ok;
    const sibling = Buffer.alloc(32, 7);
    expect(verdict(selfMadeReceipt({ sibling }))).toBe(true);
    expect(verdict(selfMadeReceipt({ sibling, listSibling: false }))).toBe(
      false,
    );
    expect(verdict(selfMadeReceipt({ sibling: Buffer.alloc(33, 7) }))).toBe(
      false,
    );
  });

  test("no `log2025` shard URL is hardcoded in source (grep-assert)", () => {
    const src = readFileSync(join(import.meta.dir, "anchor-rekor.ts"), "utf8");
    expect(src.includes("log2025")).toBe(false);
  });
});
