// src/verify-external.ts — chain-level external-anchor verification: full CMS checks for the TSA
// receipt and an offline inclusion proof for the Rekor receipt.
//
// `verifyExternal` runs `AuditChainStore.verify()` ("do the rows match their WORM anchor") and then answers
// a second question: "does a stored external-anchor receipt genuinely attest THIS tenant's current
// anchor". It DISPATCHES on the target:
//
//   TSA target  → `trusted-timestamped`: existence + anchor-byte match + FULL RFC-3161 CMS verification
//                 (token parses as CMS DER, signature verifies over the TSTInfo bound to the live anchor,
//                 timeStamping EKU, and a certificate chain to one of the caller's trust anchors).
//   Rekor target → `externally-transparent`: existence + anchor-byte match + a FULLY OFFLINE public-log
//                 check (C2SP signed-note checkpoint against the log key in the caller's TrustedRoot,
//                 RFC-6962 inclusion proof, `SHA-512(anchorBytes)` leaf-digest binding) — zero live
//                 TUF/Rekor fetch. `verifyRekorReceipt` (anchor-rekor.ts) owns the crypto; this file
//                 wires it.
//
// FAIL-CLOSED at every step: a missing/malformed receipt, a digest mismatch, a grade/target
// mismatch, or any unverifiable token/proof resolves to `{ verified: false, reason }` — never a
// throw a caller might read as "inconclusive", and never `verified: true` on doubt. GRADE HONESTY:
// the returned `grade` is exactly the target's grade; a `trusted-timestamped` receipt is NEVER
// reported as `externally-transparent`, and vice-versa (a grade/receipt mismatch fails closed).
import {
  Certificate,
  ContentInfo,
  CryptoEngine,
  type ExtKeyUsage,
  SignedData,
  setEngine,
  TSTInfo,
} from "pkijs";
import { fromBER, ObjectIdentifier } from "asn1js";
import { parseStrict, safeEqualFixed } from "@caisson-sh/kernel/node";
import type { ArtifactStore } from "./store.ts";
import {
  anchorReceiptKey,
  anchorReceiptSchema,
  sha256Hex,
  targetId,
  type AnchorGrade,
  type AnchorReceipt,
  type RekorTarget,
  type TransparencyTarget,
} from "./anchor-transparency.ts";
import { verifyRekorReceipt } from "./anchor-rekor.ts";
import type { CurrentAnchorReader } from "./anchor-checkpoint.ts";
import type { AnchorOutbox } from "./anchor-outbox.ts";
import type { AuditChainStore } from "./chain-store.ts";

/** id-kp-timeStamping — RFC-3161 requires the TSA signing cert to carry this EKU. */
const EKU_TIMESTAMPING = "1.3.6.1.5.5.7.3.8";
/** id-signedData (CMS), id-ct-TSTInfo (what an RFC-3161 token must carry) and SHA-256. */
const ID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const ID_CT_TST_INFO = "1.2.840.113549.1.9.16.1.4";
const SHA256_OID = "2.16.840.1.101.3.4.2.1";
/** The signed CMS attribute that repeats the type of the signed content. */
const ID_CONTENT_TYPE = "1.2.840.113549.1.9.3";
/** X.509 extendedKeyUsage extension OID. */
const EKU_EXTENSION_OID = "2.5.29.37";

/**
 * pkijs needs a WebCrypto engine for SignedData.verify. Bun exposes `globalThis.crypto` (WebCrypto)
 * globally; set it ONCE, idempotently. Only the TSA path uses it (the Rekor path is node:crypto).
 */
let engineReady = false;
function ensureCryptoEngine(): void {
  if (engineReady) return;
  const engine = new CryptoEngine({
    name: "caisson-audit-worm",
    crypto: globalThis.crypto,
  });
  setEngine(
    "caisson-audit-worm",
    engine as unknown as Parameters<typeof setEngine>[1],
  );
  engineReady = true;
}

/** A fresh, exactly-sized `ArrayBuffer` copy — pkijs's verify `data` param is typed `ArrayBuffer`. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer as ArrayBuffer;
}

interface VerifyExternalBase {
  /** The WORM store the receipt object is read from. */
  readonly store: ArtifactStore;
  /**
   * The tenant's log, usually the `AuditChainStore`. `readCurrentAnchor` gives the anchor and its exact
   * canonical bytes, `verify` checks the rows against it: a receipt alone says nothing about the rows.
   */
  readonly reader: CurrentAnchorReader & Pick<AuditChainStore, "verify">;
  /**
   * Durable receipt identity reader. Production wiring should pass the same outbox used by the
   * checkpoint writer so versioned backends verify the exact immutable receipt, never key-current.
   * Optional only for backward compatibility with legacy/non-versioned deployments.
   */
  readonly receiptVersions?: Pick<AnchorOutbox, "get">;
  /**
   * The root certificates (DER) of the timestamp authorities you trust. TSA path only, and needed there:
   * without one every timestamp receipt is reported `verified: false`, because the certificate inside a
   * token is chosen by whoever made the token. The token's chain is validated against them.
   */
  readonly trustAnchors?: readonly Uint8Array[];
}

/**
 * `target` is the anchor target (TSA `trusted-timestamped` or Rekor `externally-transparent`).
 *
 * `trustedRoot` is the Sigstore TrustedRoot JSON that names the logs you trust, the same one
 * `RekorAnchorLog` takes. A target that is or may be Rekor needs it: without it every Rekor receipt is
 * reported `verified: false`, because the key inside a receipt is chosen by whoever wrote the receipt.
 */
export type VerifyExternalDeps = VerifyExternalBase &
  (
    | { readonly target: TransparencyTarget; readonly trustedRoot: unknown }
    | {
        readonly target: Exclude<TransparencyTarget, RekorTarget>;
        readonly trustedRoot?: unknown;
      }
  );

/**
 * The typed verdict. `grade` is exactly the target's grade — a discriminated union on (grade, verified)
 * so the two grades never conflate, and a TSA verdict carries `chainValidated` while a Rekor verdict
 * carries the public `logIndex`.
 */
export type AnchorVerification =
  | {
      readonly grade: "trusted-timestamped";
      readonly verified: true;
      /** Always `true`: a chain that was not validated against `trustAnchors` is not verified. */
      readonly chainValidated: true;
      readonly anchorLength: number;
    }
  | {
      readonly grade: "externally-transparent";
      readonly verified: true;
      /** The public-log index the anchor is provably included at. */
      readonly logIndex: string;
      readonly anchorLength: number;
    }
  | {
      readonly grade: AnchorGrade;
      readonly verified: false;
      readonly reason: string;
    };

function fail(grade: AnchorGrade, reason: string): AnchorVerification {
  return { grade, verified: false, reason };
}

/**
 * True iff the certificate is one for timestamps only (RFC 3161, 2.3): a single extended key usage
 * extension, marked critical, with id-kp-timeStamping as its only purpose.
 */
function hasTimestampingEku(cert: Certificate | undefined): boolean {
  const [ext, ...others] = (cert?.extensions ?? []).filter(
    (e) => e.extnID === EKU_EXTENSION_OID,
  );
  if (ext === undefined || others.length > 0 || !ext.critical) return false;
  const purposes = (ext.parsedValue as ExtKeyUsage | undefined)?.keyPurposes;
  return purposes?.length === 1 && purposes[0] === EKU_TIMESTAMPING;
}

/**
 * True iff the token has exactly one signer, and that signer signed the statement "this is a TSTInfo".
 * The content type outside the signature can be changed by anybody, and pkijs only checks that the signed
 * one is there, not what it says.
 */
function signsTstInfo(signedData: SignedData): boolean {
  const [signer, ...others] = signedData.signerInfos;
  if (signer === undefined || others.length > 0) return false;
  const types = (signer.signedAttrs?.attributes ?? []).filter(
    (attribute) => attribute.type === ID_CONTENT_TYPE,
  );
  const values: unknown[] = types.flatMap((attribute) => attribute.values);
  const [value] = values;
  return (
    values.length === 1 &&
    value instanceof ObjectIdentifier &&
    value.valueBlock.toString() === ID_CT_TST_INFO
  );
}

/**
 * Verify a stored external-anchor receipt against the tenant's CURRENT anchor. Fail-closed; the returned
 * `grade` is exactly the target's grade. Dispatches TSA (full CMS) vs Rekor (offline inclusion proof).
 */
export async function verifyExternal(
  accountId: string,
  deps: VerifyExternalDeps,
): Promise<AnchorVerification> {
  const grade = deps.target.grade;

  const current = await deps.reader.readCurrentAnchor(accountId);
  if (current === null) return fail(grade, "tenant has no anchor to verify");
  if (typeof deps.reader.verify !== "function") {
    return fail(grade, "the reader cannot verify the rows of the log");
  }
  if (!(await deps.reader.verify(accountId)).valid) {
    return fail(grade, "the rows of the log do not match its current anchor");
  }

  const expectedDigest = sha256Hex(current.anchorBytes);
  const target = targetId(deps.target);
  const receiptKey = anchorReceiptKey(accountId, current.length, target);
  const receiptVersionId =
    (
      await deps.receiptVersions?.get({
        accountId,
        target,
        anchorLength: current.length,
        anchorDigest: expectedDigest,
      })
    )?.receiptVersionId ?? undefined;

  // (1) existence. A versioned backend without a durable identity is unsafe: key-current can be a
  // replacement or delete-marker successor, so refuse instead of silently verifying that object.
  const receiptMeta = await deps.store.head(receiptKey, receiptVersionId);
  if (receiptMeta === null) {
    return fail(
      grade,
      "no external-anchor receipt for the current anchor length",
    );
  }
  if (receiptMeta.versionId !== undefined && receiptVersionId === undefined) {
    return fail(
      grade,
      "external-anchor receipt has no recorded version identity",
    );
  }

  // Read + parse the receipt, fail-closed on any malformation.
  let receipt: AnchorReceipt;
  try {
    const obj = await deps.store.get(receiptKey, receiptVersionId);
    receipt = parseStrict(
      anchorReceiptSchema,
      JSON.parse(new TextDecoder().decode(obj.body)),
    );
  } catch {
    return fail(grade, "external-anchor receipt is missing or malformed");
  }

  // Grade honesty: the stored receipt's grade must match the target's grade exactly.
  if (receipt.grade !== grade) {
    return fail(
      grade,
      `receipt grade ${receipt.grade} does not match the target`,
    );
  }

  // (2) byte-match the CURRENT anchor against the receipt's stored length + digest, constant-time.
  if (receipt.anchorLength !== current.length) {
    return fail(
      grade,
      "receipt anchor length does not match the current anchor",
    );
  }
  if (!safeEqualFixed(receipt.anchorDigest, expectedDigest)) {
    return fail(
      grade,
      "receipt anchor digest does not match the current anchor (tamper)",
    );
  }

  // (3) grade-specific verification.
  if (deps.target.kind === "tsa") {
    return verifyTsaReceipt(receipt, current.anchorBytes, expectedDigest, deps);
  }
  if (deps.target.kind === "rekor") {
    return verifyRekorExternal(receipt, current.anchorBytes, deps.trustedRoot);
  }
  // OTS: v1.1 ships the submit leg only. Offline verification requires upgrading the `.ots` proof
  // and confirming the Bitcoin commitment via block headers — a documented seam, out of scope here.
  // Fail closed HONESTLY rather than claim a grade we cannot prove offline.
  return fail(
    grade,
    "OpenTimestamps offline verification requires Bitcoin block headers (documented seam, out of scope in v1.1)",
  );
}

/** The TSA `trusted-timestamped` path: full RFC-3161 CMS verification. */
async function verifyTsaReceipt(
  receipt: AnchorReceipt,
  anchorBytes: Uint8Array,
  expectedDigest: string,
  deps: VerifyExternalDeps,
): Promise<AnchorVerification> {
  const grade = "trusted-timestamped" as const;
  if (receipt.receipt.algorithm !== "rfc3161") {
    return fail(grade, "receipt is not an RFC-3161 timestamp receipt");
  }
  const token = receipt.receipt;
  if (!safeEqualFixed(token.messageImprint, expectedDigest)) {
    return fail(
      grade,
      "receipt timestamp imprint does not match the current anchor",
    );
  }

  if (deps.trustAnchors === undefined || deps.trustAnchors.length === 0) {
    return fail(
      grade,
      "no trustAnchors were supplied, so the authority that signed the timestamp is not known to be genuine",
    );
  }

  ensureCryptoEngine();

  let signedData: SignedData;
  let tstInfo: TSTInfo;
  try {
    const tokenDer = Uint8Array.from(Buffer.from(token.token, "base64"));
    const asn1 = fromBER(tokenDer);
    if (asn1.offset === -1)
      return fail(grade, "timestamp token is not valid DER");
    const contentInfo = new ContentInfo({ schema: asn1.result });
    if (contentInfo.contentType !== ID_SIGNED_DATA) {
      return fail(grade, "timestamp token is not a valid CMS SignedData");
    }
    signedData = new SignedData({ schema: contentInfo.content });
    // pkijs compares the anchor with the token ONLY when the signed content is a TSTInfo. For any other
    // content type it checks the signature over that content and ignores the anchor.
    const { eContentType, eContent } = signedData.encapContentInfo;
    if (eContentType !== ID_CT_TST_INFO || eContent === undefined) {
      return fail(
        grade,
        "timestamp token does not contain an RFC-3161 TSTInfo",
      );
    }
    tstInfo = TSTInfo.fromBER(new Uint8Array(eContent.valueBlock.valueHexView));
  } catch {
    return fail(grade, "timestamp token is not a valid CMS SignedData");
  }
  if (!signsTstInfo(signedData)) {
    return fail(
      grade,
      "timestamp token is not signed as a TSTInfo by exactly one signer",
    );
  }
  const { hashAlgorithm, hashedMessage } = tstInfo.messageImprint;
  if (hashAlgorithm.algorithmId !== SHA256_OID) {
    return fail(grade, "timestamp token imprint is not SHA-256");
  }
  const imprint = Buffer.from(hashedMessage.valueBlock.valueHexView);
  if (!safeEqualFixed(imprint.toString("hex"), expectedDigest)) {
    return fail(
      grade,
      "timestamp token imprint does not match the current anchor",
    );
  }
  // Only the time inside the token is signed; the one in the receipt is a copy anybody can change.
  if (tstInfo.genTime.getTime() !== Date.parse(token.timestampedAt)) {
    return fail(
      grade,
      "receipt time does not match the signed time in the timestamp token",
    );
  }

  let trustedCerts: Certificate[];
  try {
    trustedCerts = deps.trustAnchors.map((der) => {
      const parsed = fromBER(Uint8Array.from(der));
      if (parsed.offset === -1) throw new Error("bad anchor DER");
      return new Certificate({ schema: parsed.result });
    });
  } catch {
    return fail(grade, "a configured TSA trust anchor is not valid DER");
  }

  let result: { signatureVerified?: boolean; signerCertificate?: Certificate };
  try {
    result = (await signedData.verify({
      signer: 0,
      data: toArrayBuffer(anchorBytes),
      checkChain: true,
      trustedCerts,
      extendedMode: true,
    })) as { signatureVerified?: boolean; signerCertificate?: Certificate };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(grade, `timestamp token verification failed: ${message}`);
  }

  if (result.signatureVerified !== true) {
    return fail(grade, "timestamp token signature did not verify");
  }
  if (!hasTimestampingEku(result.signerCertificate)) {
    return fail(
      grade,
      "timestamp signer certificate lacks a critical EKU for timeStamping alone",
    );
  }

  return {
    grade,
    verified: true,
    chainValidated: true,
    anchorLength: receipt.anchorLength,
  };
}

/** The Rekor `externally-transparent` path: fully offline public-log inclusion verification. */
function verifyRekorExternal(
  receipt: AnchorReceipt,
  anchorBytes: Uint8Array,
  trustedRoot: unknown,
): AnchorVerification {
  const grade = "externally-transparent" as const;
  if (receipt.receipt.algorithm !== "rekor-v2-hashedrekord") {
    return fail(grade, "receipt is not a Rekor transparency receipt");
  }
  const result = verifyRekorReceipt(receipt.receipt, anchorBytes, trustedRoot);
  if (!result.ok) return fail(grade, result.reason);
  return {
    grade,
    verified: true,
    logIndex: result.logIndex,
    anchorLength: receipt.anchorLength,
  };
}
