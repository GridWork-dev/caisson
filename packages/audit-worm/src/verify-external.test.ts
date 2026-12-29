// Unit + integration coverage for `verifyExternal`. Network-free: a REAL self-signed RFC-3161
// TimeStampToken is minted in-process with pkijs so the full DER parse + CMS signature verify + TSA
// cert-chain validation path runs in CI (the deterministic checkpoint stub's opaque token can't
// vouch for it — that stub proves the state machine, this proves the crypto).
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AlgorithmIdentifier,
  Attribute,
  AttributeTypeAndValue,
  BasicConstraints,
  Certificate,
  ContentInfo,
  CryptoEngine,
  EncapsulatedContentInfo,
  Extension,
  ExtKeyUsage,
  getCrypto,
  IssuerAndSerialNumber,
  MessageImprint,
  setEngine,
  SignedAndUnsignedAttributes,
  SignedData,
  SignerInfo,
  TSTInfo,
} from "pkijs";
import * as asn1js from "asn1js";
import { LocalArtifactStore } from "./store.local.ts";
import type { ArtifactStore } from "./store.ts";
import {
  anchorReceiptKey,
  type AnchorGrade,
  type AnchorReceipt,
  type TsaTarget,
} from "./anchor-transparency.ts";
import { rekorEntryToReceipt } from "./anchor-rekor.ts";
import { verifyExternal, type VerifyExternalDeps } from "./verify-external.ts";

setDefaultTimeout(30_000);

const SHA256_OID = "2.16.840.1.101.3.4.2.1";
const SHA1_OID = "1.3.14.3.2.26";
const ID_DATA = "1.2.840.113549.1.7.1";
const EKU_TIMESTAMPING = "1.3.6.1.5.5.7.3.8";
const EKU_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const ID_CT_TSTINFO = "1.2.840.113549.1.9.16.1.4";
const ID_SIGNED_DATA = "1.2.840.113549.1.7.2";

const TARGET: TsaTarget = {
  kind: "tsa",
  url: "https://tsa.example/tsr",
  grade: "trusted-timestamped",
};
const GEN_TIME = new Date("2026-07-13T00:00:00.000Z");
const FAR_FUTURE = new Date(Date.now() + 1_000_000_000_000);

let store: LocalArtifactStore;
let tmpDir: string;

/** A signing context: an RSA key + a self-signed CA cert (optionally carrying the timeStamping EKU). */
interface SigningCtx {
  readonly key: CryptoKeyPair;
  readonly cert: Certificate;
  readonly caDer: Uint8Array;
}
let ctx: SigningCtx; // a proper TSA cert (BasicConstraints CA + timeStamping EKU)
let wrongEkuCtxs: SigningCtx[]; // no EKU, one that is not critical, one with a second purpose

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Build a self-signed RSA CA cert; `withEku` adds id-kp-timeStamping (a real TSA cert carries it). */
async function makeSigningCtx(
  withEku: boolean | { critical: boolean; purposes: string[] },
  name = "Caisson Test TSA",
): Promise<SigningCtx> {
  const engine = getCrypto(true);
  const key = (await engine.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const cert = new Certificate();
  cert.version = 2;
  cert.serialNumber = new asn1js.Integer({ value: 1 });
  for (const nameObj of [cert.issuer, cert.subject]) {
    nameObj.typesAndValues.push(
      new AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new asn1js.PrintableString({ value: name }),
      }),
    );
  }
  // Keep validity inside UTCTime's 1950–2049 range (pkijs defaults notBefore/notAfter to UTCTime;
  // a >2049 date silently overflows the encoding) and covering GEN_TIME.
  cert.notBefore.value = new Date("2020-01-01T00:00:00Z");
  cert.notAfter.value = new Date("2045-01-01T00:00:00Z");
  const bc = new BasicConstraints({ cA: true });
  const extensions = [
    new Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: bc.toSchema().toBER(false),
      parsedValue: bc,
    }),
  ];
  if (withEku !== false) {
    const { critical, purposes } =
      withEku === true
        ? { critical: true, purposes: [EKU_TIMESTAMPING] }
        : withEku;
    const eku = new ExtKeyUsage({ keyPurposes: purposes });
    extensions.push(
      new Extension({
        extnID: "2.5.29.37",
        critical,
        extnValue: eku.toSchema().toBER(false),
        parsedValue: eku,
      }),
    );
  }
  cert.extensions = extensions;
  await cert.subjectPublicKeyInfo.importKey(key.publicKey, engine);
  await cert.sign(key.privateKey, "SHA-256", engine);
  const caDer = new Uint8Array(cert.toSchema().toBER(false));
  return { key, cert, caDer };
}

/** Mint a real DER `TimeStampToken` (base64) attesting the hash of `anchorBytes` at `genTime`. */
async function signTsaToken(
  signing: SigningCtx,
  anchorBytes: Uint8Array,
  genTime: Date,
  hash: "sha256" | "sha1" = "sha256",
  signedTypes?: readonly (string | null)[],
): Promise<string> {
  const imprint = createHash(hash).update(anchorBytes).digest();
  const tstInfo = new TSTInfo({
    version: 1,
    policy: "1.2.3.4.1",
    messageImprint: new MessageImprint({
      hashAlgorithm: new AlgorithmIdentifier({
        algorithmId: hash === "sha256" ? SHA256_OID : SHA1_OID,
        algorithmParams: new asn1js.Null(),
      }),
      hashedMessage: new asn1js.OctetString({ valueHex: imprint }),
    }),
    serialNumber: new asn1js.Integer({ value: 1 }),
    genTime,
  });
  return signCms(
    signing,
    ID_CT_TSTINFO,
    tstInfo.toSchema().toBER(false),
    signedTypes,
  );
}

/**
 * Sign `content` as CMS SignedData (base64 DER). `contentType` is the type outside the signature,
 * `signedTypes` what each signer states inside it; a real token has one signer, and both are the same.
 */
async function signCms(
  signing: SigningCtx,
  contentType: string,
  content: ArrayBuffer,
  signedTypes: readonly (string | null)[] = [contentType],
): Promise<string> {
  const engine = getCrypto(true);

  // Assign eContent AFTER construction so pkijs does not force it CONSTRUCTED (its own verify reads
  // valueHexView, which is empty for a constructed octet string — real RFC-3161 tokens are primitive).
  const encap = new EncapsulatedContentInfo({ eContentType: contentType });
  encap.eContent = new asn1js.OctetString({ valueHex: content });
  const signed = new SignedData({
    version: 3,
    encapContentInfo: encap,
    signerInfos: signedTypes.map(
      (signedType) =>
        new SignerInfo({
          version: 1,
          sid: new IssuerAndSerialNumber({
            issuer: signing.cert.issuer,
            serialNumber: signing.cert.serialNumber,
          }),
          ...(signedType === null
            ? {}
            : {
                signedAttrs: new SignedAndUnsignedAttributes({
                  type: 0,
                  attributes: [
                    new Attribute({
                      type: "1.2.840.113549.1.9.3",
                      values: [
                        new asn1js.ObjectIdentifier({ value: signedType }),
                      ],
                    }),
                    new Attribute({
                      type: "1.2.840.113549.1.9.4",
                      values: [
                        new asn1js.OctetString({
                          valueHex: createHash("sha256")
                            .update(new Uint8Array(content))
                            .digest(),
                        }),
                      ],
                    }),
                  ],
                }),
              }),
        }),
    ),
    certificates: [signing.cert],
  });
  for (const index of signedTypes.keys()) {
    await signed.sign(
      signing.key.privateKey,
      index,
      "SHA-256",
      undefined,
      engine,
    );
  }
  const cms = new ContentInfo({
    contentType: ID_SIGNED_DATA,
    content: signed.toSchema(true),
  });
  return Buffer.from(cms.toSchema().toBER(false)).toString("base64");
}

/** A log with one fixed anchor and rows that match it. */
function fixedReader(
  bytes: Uint8Array,
  length: number,
): VerifyExternalDeps["reader"] {
  return {
    verify: () => Promise.resolve({ valid: true, brokenAt: null }),
    readCurrentAnchor: () =>
      Promise.resolve({ length, anchorBytes: Uint8Array.from(bytes) }),
  };
}

/** Write an AnchorReceipt to the WORM key for (accountId, length, tsa). */
async function writeReceipt(
  accountId: string,
  length: number,
  fields: {
    anchorDigest: string;
    messageImprint: string;
    token: string;
    grade?: AnchorGrade;
    timestampedAt?: string;
  },
  target: ArtifactStore = store,
): Promise<void> {
  const receipt: AnchorReceipt = {
    accountId,
    target: "tsa",
    anchorLength: length,
    anchorDigest: fields.anchorDigest,
    grade: fields.grade ?? "trusted-timestamped",
    receipt: {
      authority: TARGET.url,
      algorithm: "rfc3161",
      hashAlgorithm: "sha256",
      messageImprint: fields.messageImprint,
      token: fields.token,
      timestampedAt: fields.timestampedAt ?? GEN_TIME.toISOString(),
    },
    receiptedAt: "2026-07-13T00:00:01.000Z",
  };
  await target.put(
    anchorReceiptKey(accountId, length, "tsa"),
    new TextEncoder().encode(JSON.stringify(receipt)),
    { retainUntil: FAR_FUTURE, contentType: "application/json" },
  );
}

beforeAll(async () => {
  const engine = new CryptoEngine({
    name: "caisson-test",
    crypto: globalThis.crypto,
  });
  setEngine(
    "caisson-test",
    engine as unknown as Parameters<typeof setEngine>[1],
  );
  tmpDir = await mkdtemp(join(tmpdir(), "verify-external-"));
  store = new LocalArtifactStore(tmpDir);
  ctx = await makeSigningCtx(true);
  wrongEkuCtxs = await Promise.all([
    makeSigningCtx(false),
    makeSigningCtx({ critical: false, purposes: [EKU_TIMESTAMPING] }),
    makeSigningCtx({
      critical: true,
      purposes: [EKU_SERVER_AUTH, EKU_TIMESTAMPING],
    }),
  ]);
});

afterAll(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

describe("verifyExternal — happy path (full CMS depth)", () => {
  test("a matching receipt with a configured trust anchor verifies + validates the chain", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":3,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    const token = await signTsaToken(ctx, bytes, GEN_TIME);
    await writeReceipt(acct, 3, {
      anchorDigest: digest,
      messageImprint: digest,
      token,
    });

    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(bytes, 3),
      target: TARGET,
      trustAnchors: [ctx.caDer],
    });
    expect(r).toEqual({
      grade: "trusted-timestamped",
      verified: true,
      chainValidated: true,
      anchorLength: 3,
    });
  });

  test("a self-made timestamp is refused: without trust anchors, and by somebody else's", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":4,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    // Correct in every respect, but signed with a certificate its maker issued a moment ago.
    const selfMade = await makeSigningCtx(true, "Self-made TSA");
    await writeReceipt(acct, 4, {
      anchorDigest: digest,
      messageImprint: digest,
      token: await signTsaToken(selfMade, bytes, GEN_TIME),
    });
    const verifyWith = (trustAnchors?: readonly Uint8Array[]) =>
      verifyExternal(acct, {
        store,
        reader: fixedReader(bytes, 4),
        target: TARGET,
        ...(trustAnchors === undefined ? {} : { trustAnchors }),
      });

    for (const none of [undefined, []]) {
      const r = await verifyWith(none);
      expect(r.verified).toBe(false);
      if (!r.verified) expect(r.reason).toContain("trustAnchors");
    }
    expect((await verifyWith([ctx.caDer])).verified).toBe(false);
    expect((await verifyWith([selfMade.caDer])).verified).toBe(true);
  });
});

describe("verifyExternal — fail-closed", () => {
  test("a genuine receipt does not cover rows that no longer match the anchor", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":2,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    await writeReceipt(acct, 2, {
      anchorDigest: digest,
      messageImprint: digest,
      token: await signTsaToken(ctx, bytes, GEN_TIME),
    });
    const { readCurrentAnchor, verify } = fixedReader(bytes, 2);
    const verifyWith = (reader: unknown) =>
      verifyExternal(acct, {
        store,
        reader: reader as VerifyExternalDeps["reader"],
        target: TARGET,
        trustAnchors: [ctx.caDer],
      });

    expect((await verifyWith({ readCurrentAnchor, verify })).verified).toBe(
      true,
    );
    const changed = () => Promise.resolve({ valid: false, brokenAt: 1 });
    expect(await verifyWith({ readCurrentAnchor, verify: changed })).toEqual({
      grade: "trusted-timestamped",
      verified: false,
      reason: "the rows of the log do not match its current anchor",
    });
    // Without types a reader that cannot check the rows can still be passed.
    expect(await verifyWith({ readCurrentAnchor })).toEqual({
      grade: "trusted-timestamped",
      verified: false,
      reason: "the reader cannot verify the rows of the log",
    });
  });

  test("a versioned receipt without a durably recorded identity is refused", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":12,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    const token = await signTsaToken(ctx, bytes, GEN_TIME);
    await writeReceipt(acct, 12, {
      anchorDigest: digest,
      messageImprint: digest,
      token,
    });
    const versionedStore: ArtifactStore = {
      put: store.put.bind(store),
      get: store.get.bind(store),
      head: async (key, versionId) => {
        void versionId;
        const meta = await store.head(key);
        return meta === null ? null : { ...meta, versionId: "provider-v1" };
      },
      extendRetention: store.extendRetention.bind(store),
    };

    const result = await verifyExternal(acct, {
      store: versionedStore,
      reader: fixedReader(bytes, 12),
      target: TARGET,
    });

    expect(result.verified).toBe(false);
    if (!result.verified) {
      expect(result.reason).toContain("recorded version");
    }
  });

  test("no receipt → not verified", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":1,"tipHash":"${acct}"}`);
    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(bytes, 1),
      target: TARGET,
    });
    expect(r.verified).toBe(false);
    expect(r).toMatchObject({ grade: "trusted-timestamped" });
  });

  test("no chain → not verified (nothing to attest)", async () => {
    const acct = randomUUID();
    const r = await verifyExternal(acct, {
      store,
      reader: {
        ...fixedReader(new Uint8Array(), 0),
        readCurrentAnchor: () => Promise.resolve(null),
      },
      target: TARGET,
    });
    expect(r.verified).toBe(false);
  });

  test("a tampered anchor (digest mismatch vs receipt) fails closed", async () => {
    const acct = randomUUID();
    const original = new TextEncoder().encode(
      `{"length":5,"tipHash":"${acct}"}`,
    );
    const digest = sha256Hex(original);
    const token = await signTsaToken(ctx, original, GEN_TIME);
    await writeReceipt(acct, 5, {
      anchorDigest: digest,
      messageImprint: digest,
      token,
    });
    // The reader now returns DIFFERENT bytes for the same length — the anchor was rewritten.
    const tampered = new TextEncoder().encode(
      `{"length":5,"tipHash":"forged!"}`,
    );
    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(tampered, 5),
      target: TARGET,
      trustAnchors: [ctx.caDer],
    });
    expect(r.verified).toBe(false);
    if (!r.verified) expect(r.reason).toContain("digest");
  });

  test("a token that attests DIFFERENT bytes than the receipt claims fails closed (CMS imprint)", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":6,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    // Receipt's stored digest/imprint MATCH the current anchor (step-2 passes), but the token was
    // minted over UNRELATED bytes — only the full CMS verify catches it.
    const otherBytes = new TextEncoder().encode("unrelated-anchor");
    const token = await signTsaToken(ctx, otherBytes, GEN_TIME);
    await writeReceipt(acct, 6, {
      anchorDigest: digest,
      messageImprint: digest,
      token,
    });
    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(bytes, 6),
      target: TARGET,
      trustAnchors: [ctx.caDer],
    });
    expect(r.verified).toBe(false);
    if (!r.verified) expect(r.reason).toContain("imprint");
  });

  test.each([
    [
      "signed content that is not a timestamp",
      "TSTInfo",
      () =>
        signCms(
          ctx,
          ID_DATA,
          new TextEncoder().encode("an unrelated document").buffer,
        ),
    ],
    [
      "a timestamp over a SHA-1 hash of the anchor",
      "SHA-256",
      (bytes: Uint8Array) => signTsaToken(ctx, bytes, GEN_TIME, "sha1"),
    ],
    [
      "a timestamp that was signed as an ordinary document",
      "exactly one signer",
      (bytes: Uint8Array) =>
        signTsaToken(ctx, bytes, GEN_TIME, "sha256", [ID_DATA]),
    ],
    [
      "a timestamp whose signature states no content type",
      "exactly one signer",
      (bytes: Uint8Array) =>
        signTsaToken(ctx, bytes, GEN_TIME, "sha256", [null]),
    ],
    [
      "a timestamp with a second signer",
      "exactly one signer",
      (bytes: Uint8Array) =>
        signTsaToken(ctx, bytes, GEN_TIME, "sha256", [
          ID_CT_TSTINFO,
          ID_CT_TSTINFO,
        ]),
    ],
  ])(
    "%s, signed by a trusted certificate, fails closed",
    async (_name, reason, mint) => {
      const acct = randomUUID();
      const bytes = new TextEncoder().encode(
        `{"length":10,"tipHash":"${acct}"}`,
      );
      const digest = sha256Hex(bytes);
      await writeReceipt(acct, 10, {
        anchorDigest: digest,
        messageImprint: digest,
        token: await mint(bytes),
      });
      const r = await verifyExternal(acct, {
        store,
        reader: fixedReader(bytes, 10),
        target: TARGET,
        trustAnchors: [ctx.caDer],
      });
      expect(r.verified).toBe(false);
      if (!r.verified) expect(r.reason).toContain(reason);
    },
  );

  test.each(["2025-01-01T00:00:00.000Z", "not a time"])(
    "a receipt whose time (%s) is not the signed time fails closed",
    async (timestampedAt) => {
      const acct = randomUUID();
      const bytes = new TextEncoder().encode(
        `{"length":11,"tipHash":"${acct}"}`,
      );
      const digest = sha256Hex(bytes);
      await writeReceipt(acct, 11, {
        anchorDigest: digest,
        messageImprint: digest,
        token: await signTsaToken(ctx, bytes, GEN_TIME),
        timestampedAt,
      });
      const r = await verifyExternal(acct, {
        store,
        reader: fixedReader(bytes, 11),
        target: TARGET,
        trustAnchors: [ctx.caDer],
      });
      expect(r.verified).toBe(false);
      if (!r.verified) expect(r.reason).toContain("signed time");
    },
  );

  test("a malformed token fails closed", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":7,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    await writeReceipt(acct, 7, {
      anchorDigest: digest,
      messageImprint: digest,
      token: Buffer.from("not-a-real-cms-token").toString("base64"),
    });
    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(bytes, 7),
      target: TARGET,
      trustAnchors: [ctx.caDer],
    });
    expect(r.verified).toBe(false);
    if (!r.verified) expect(r.reason).toMatch(/CMS|DER/);
  });

  test("a signer cert that is not for timestamps alone fails closed", async () => {
    for (const signing of wrongEkuCtxs) {
      const acct = randomUUID();
      const bytes = new TextEncoder().encode(
        `{"length":8,"tipHash":"${acct}"}`,
      );
      const digest = sha256Hex(bytes);
      await writeReceipt(acct, 8, {
        anchorDigest: digest,
        messageImprint: digest,
        token: await signTsaToken(signing, bytes, GEN_TIME),
      });
      const r = await verifyExternal(acct, {
        store,
        reader: fixedReader(bytes, 8),
        target: TARGET,
        trustAnchors: [signing.caDer],
      });
      expect(r.verified).toBe(false);
      if (!r.verified) expect(r.reason).toContain("EKU");
    }
  });

  test("a receipt stamped externally-transparent is refused in v1", async () => {
    const acct = randomUUID();
    const bytes = new TextEncoder().encode(`{"length":9,"tipHash":"${acct}"}`);
    const digest = sha256Hex(bytes);
    const token = await signTsaToken(ctx, bytes, GEN_TIME);
    await writeReceipt(acct, 9, {
      anchorDigest: digest,
      messageImprint: digest,
      token,
      grade: "externally-transparent",
    });
    const r = await verifyExternal(acct, {
      store,
      reader: fixedReader(bytes, 9),
      target: TARGET,
    });
    expect(r.verified).toBe(false);
    // never reports the externally-transparent grade in v1
    expect(r.grade).toBe("trusted-timestamped");
  });
});

describe("verifyExternal — Rekor target", () => {
  const readFixture = (name: string): unknown =>
    JSON.parse(
      readFileSync(
        join(import.meta.dir, "__fixtures__", "rekor-v2", name),
        "utf8",
      ),
      // The fixture stores the long base64 field as short lines; join them back.
      (key, value: unknown) =>
        key === "canonicalizedBody" && Array.isArray(value)
          ? value.join("")
          : value,
    );
  // The exact bytes the recorded log entry was made for.
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      length: 42,
      tipHash: "a".repeat(64),
      genesisHash: "b".repeat(64),
    }),
  );

  test("a recorded receipt verifies with the caller's trustedRoot, and only with it", async () => {
    const acct = randomUUID();
    const trustedRoot = readFixture("trusted_root.json");
    const receipt: AnchorReceipt = {
      accountId: acct,
      target: "rekor",
      anchorLength: 42,
      anchorDigest: sha256Hex(bytes),
      grade: "externally-transparent",
      receipt: rekorEntryToReceipt(
        readFixture("golden-entry.json"),
        trustedRoot,
      ),
      receiptedAt: "2026-07-13T00:00:01.000Z",
    };
    await store.put(
      anchorReceiptKey(acct, 42, "rekor"),
      new TextEncoder().encode(JSON.stringify(receipt)),
      { retainUntil: FAR_FUTURE, contentType: "application/json" },
    );
    const deps = {
      store,
      reader: fixedReader(bytes, 42),
      target: { kind: "rekor", grade: "externally-transparent" },
    } as const;

    expect(await verifyExternal(acct, { ...deps, trustedRoot })).toMatchObject({
      grade: "externally-transparent",
      verified: true,
      anchorLength: 42,
    });
    // @ts-expect-error a Rekor target without a trustedRoot does not compile, and is refused at run time
    expect(await verifyExternal(acct, deps)).toEqual({
      grade: "externally-transparent",
      verified: false,
      reason:
        "no trustedRoot was supplied, so the log that signed the receipt is not known to be genuine",
    });
  });
});
