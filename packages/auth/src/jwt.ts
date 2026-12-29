// EdDSA (Ed25519) account JWT — the cross-plane / cross-service seam. Any Ed25519 issuer can mint
// these. With better-auth's JWT plugin, `definePayload` must return `account_id` and `role`. This
// package does not read a JWKS: pass the public key in. Asymmetric verify via node:crypto — NOT
// timingSafeEqual (that is for opaque Bearer tokens) and NOT crypto for symmetric HMAC (that is
// the Stripe webhook path).
import {
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { AuthnError } from "@caisson-sh/kernel";
import type { Role, SessionContext } from "./session.ts";

export interface AccountClaims {
  userId: string;
  accountId: string;
  role: Role;
}

export interface SignOptions {
  ttlSeconds?: number;
  /** Override the current time (seconds). For tests. */
  now?: number;
}

const HEADER = { alg: "EdDSA", typ: "JWT" } as const;
/** The names a header may give this signature: `EdDSA`, and `Ed25519` since RFC 9864. */
const ACCEPTED_ALGORITHMS: readonly unknown[] = ["EdDSA", "Ed25519"];

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Generate an Ed25519 keypair (issuer holds the private key; verifiers cache the public key). */
export function generateAccountKeyPair(): {
  publicKey: KeyObject;
  privateKey: KeyObject;
} {
  return generateKeyPairSync("ed25519");
}

export function signAccountJwt(
  claims: AccountClaims,
  privateKey: KeyObject,
  { ttlSeconds = 900, now = Math.floor(Date.now() / 1000) }: SignOptions = {},
): string {
  const payload = {
    sub: claims.userId,
    account_id: claims.accountId,
    role: claims.role,
    iat: now,
    exp: now + ttlSeconds,
  };
  const signingInput = `${encodeSegment(HEADER)}.${encodeSegment(payload)}`;
  const signature = cryptoSign(null, Buffer.from(signingInput), privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

/**
 * Verify an account JWT against the public key and return the session it asserts. Throws
 * `AuthnError` (401) on a malformed token, bad signature, expiry, or invalid claims — never
 * leaks why beyond a generic reason.
 */
export function verifyAccountJwt(
  token: string,
  publicKey: KeyObject,
  { now = Math.floor(Date.now() / 1000) }: { now?: number } = {},
): SessionContext {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthnError("Invalid token");
  const [headerSeg, payloadSeg, signatureSeg] = parts as [
    string,
    string,
    string,
  ];

  // The decoder skips every character that is not base64url. Only the exact spelling is accepted, or one
  // token would have many, and a list of refused tokens could be passed by adding a character.
  const signature = Buffer.from(signatureSeg, "base64url");
  if (signature.toString("base64url") !== signatureSeg) {
    throw new AuthnError("Invalid token");
  }

  const signingInput = `${headerSeg}.${payloadSeg}`;
  let valid: boolean;
  try {
    valid = cryptoVerify(null, Buffer.from(signingInput), publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new AuthnError("Invalid token");

  let algorithm: unknown;
  let claims: Record<string, unknown>;
  try {
    const parse = (segment: string): Record<string, unknown> =>
      JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
    algorithm = parse(headerSeg).alg;
    claims = parse(payloadSeg);
  } catch {
    throw new AuthnError("Invalid token");
  }

  if (!ACCEPTED_ALGORITHMS.includes(algorithm)) {
    throw new AuthnError("Invalid token");
  }
  // The payload of a correctly signed token can still be `null` or another bare value.
  if (claims === null || typeof claims !== "object") {
    throw new AuthnError("Invalid token");
  }
  if (typeof claims.exp !== "number" || claims.exp <= now) {
    throw new AuthnError("Invalid token");
  }
  const { sub, account_id: accountId, role } = claims;
  if (
    typeof sub !== "string" ||
    sub === "" ||
    typeof accountId !== "string" ||
    accountId === "" ||
    (role !== "owner" && role !== "seat")
  ) {
    throw new AuthnError("Invalid token");
  }
  return { userId: sub, accountId, role };
}
