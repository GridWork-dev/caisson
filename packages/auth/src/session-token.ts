// Session-token hash-at-rest (Path B — the better-auth adapter wrap). Pure crypto, NO better-auth
// import: this file is base-package code (`@caisson-sh/auth`, Apache-2.0) that any caller may
// import, while the provider-coupled wrap that knows better-auth's query shape stays in your app,
// outside this package.
//
// Design: ONE derived value, an HMAC-SHA-256 lookup key, replaces the raw token in the EXISTING
// `session.token` column (already unique-indexed by better-auth) — no schema change, no second
// column. The DB does a plain indexed equality match on the lookup key; there is no
// application-level secret comparison anywhere in this design for `crypto.timingSafeEqual` to guard
// (it would only matter if some other path directly compared two raw token strings, which this
// design has none of).
import { createHmac } from "node:crypto";
import { ConfigError } from "@caisson-sh/kernel";

/**
 * HMAC-SHA-256 of `rawToken` keyed by `hmacKey`, hex-encoded (64 lowercase hex characters).
 * Deterministic — same inputs always produce the same lookup key, so it doubles as an indexed
 * database lookup value. The key never touches the database: a Postgres dump alone cannot be
 * reversed back into a usable session cookie without `hmacKey`. An empty `hmacKey` (a setting that was
 * never filled in) throws: the result would be a plain hash that anyone can compute.
 */
export function deriveTokenLookupKey(
  rawToken: string,
  hmacKey: string,
): string {
  if (hmacKey === "") {
    throw new ConfigError("deriveTokenLookupKey requires a non-empty hmacKey");
  }
  return createHmac("sha256", hmacKey).update(rawToken).digest("hex");
}
