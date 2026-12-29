// src/embed-scrub-guard.ts — the cloud-embed secret-scrub guard (security-critical). The Embedder
// PORT is the ONE path that can carry adopter content OFF the box (to a cloud embedder). Before any
// such egress, credential-bearing spans MUST be scrubbed, and the embed transport stays a
// TEST-DOUBLED seam — no live cloud call ever runs in CI (the live transport is the only
// un-exercised path).
//
// Threats this guard models: (1) credentials egressing to a cloud embedder (personal data such as
// names or emails is not removed) — every text is run through `scrubForEgress` BEFORE it leaves; (2)
// a secret landing in a log/sink — nothing here logs the input, and thrown errors carry only a
// status/dim, never the content, the `apiKey`, or the rejected value; (3) a live cloud call sneaking
// into CI — the transport defaults to `fetchWithTimeout` but is an injectable seam tests replace with
// a double.
//
// `scrubForEgress`/`looksLikeSecret` moved to `@caisson-sh/kernel` (`secret-scrub.ts`) — kernel is
// the lowest-license, zero-dep home both this package and `guardrails` already depend on, so the
// scrub predicate has exactly ONE implementation. Re-exported here so this module's public surface
// (and every existing import of it) stays unchanged. The scrub contract itself is still
// golden-pinned at `src/__golden__/scrub.json` (applied in this fixed order, each secret span
// collapsing to the constant sentinel `[REDACTED]` — no entropy is ever echoed):
//   A. PEM private-key block  → the whole armored block to the sentinel.
//   B. URL userinfo password  (`scheme://user:pass@host`) → `scheme://user:[REDACTED]@host`.
//   C. Secret-NAMED assignment(`<key><sep><value>`, key in the secret-name set) → drop the value.
//   D. Bare inline token shape (AWS / GitHub / OpenAI / JWT, no key=value context) → the sentinel.
// Non-secret text passes through unchanged (no false-positive redaction).
import { z } from "zod";
import {
  fetchWithTimeout,
  InternalError,
  looksLikeSecret,
  parseStrict,
  scrubForEgress,
  strictObject,
} from "@caisson-sh/kernel";
// The `/node` subpath, not the root: `ssrf.ts` reaches `node:dns/promises`. Safe here because
// `createCloudEmbedder` is exported only from the node entry (`index.ts`) — never from
// `./browser`, whose graph deliberately excludes this module.
import {
  assertSafePublicUrl,
  assertSafePublicUrlResolved,
} from "@caisson-sh/kernel/node";
import { assertEmbeddingDim } from "./embedder.ts";
import type { Embedder } from "./embedder.ts";

export { scrubForEgress, looksLikeSecret };

const CREDENTIAL_ASSIGNMENT =
  /(?<![\w-])(([\w-]+)["']?[ \t]*[:=][ \t]*)(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|'((?:[^'\\\r\n]|\\[^\r\n])*)'|([^\s,;"'}]+)|(["'][^\r\n]*))/gi;
const CREDENTIAL_NAME =
  /api[_-]?key|secret|token|passwd|password|pwd|authorization|bearer|access[_-]?key|private[_-]?key/i;
const SCHEMED_AUTHORIZATION =
  /(?<![\w-])((?:[\w-]*[-_])?authorization["']?[ \t]*[:=][ \t]*)(?:Bearer|Basic|Token)[ \t]+[^\s,;"'}]+/gi;
const PASSWORD_ONLY_URL = /(?<![\w+.-])([a-z][a-z0-9+.-]*:\/\/:)[^/@\s]+@/gi;
const TOKEN_COUNT =
  /^(?:max|input|output|total|prompt|completion)[_-]?tokens$/i;

function scrubResidualCredentials(text: string): string {
  // Only authorization fields can consume both a scheme and a value. Applying the
  // same rule to every assignment could swallow a later credential in harmless text.
  return text
    .replace(SCHEMED_AUTHORIZATION, "$1[REDACTED]")
    .replace(
      CREDENTIAL_ASSIGNMENT,
      (
        match: string,
        prefix: string,
        name: string,
        quoted?: string,
        singleQuoted?: string,
        bare?: string,
        unterminated?: string,
      ): string => {
        const value = quoted ?? singleQuoted ?? bare ?? unterminated;
        if (!CREDENTIAL_NAME.test(name) || !value || value === "[REDACTED]")
          return match;
        if (
          bare !== undefined &&
          /:\s*$/.test(prefix) &&
          (/^(?:null|true|false)$/.test(bare) ||
            (TOKEN_COUNT.test(name) && /^\d+$/.test(bare)))
        )
          return match;
        if (quoted !== undefined) return `${prefix}"[REDACTED]"`;
        if (singleQuoted !== undefined) return `${prefix}'[REDACTED]'`;
        return `${prefix}[REDACTED]`;
      },
    )
    .replace(PASSWORD_ONLY_URL, "$1[REDACTED]@");
}

/**
 * Wrap ANY embedder so every text is scrubbed BEFORE it reaches the backend (the cloud-egress guard).
 * Engine-neutral — works for a local or cloud backend; the wrapped embedder never sees a raw secret,
 * and nothing here logs the input. This is the reusable primitive the cloud transport composes.
 */
export function guardEmbedder(inner: Embedder): Embedder {
  return {
    dim: inner.dim,
    embed: (text: string): Promise<number[]> =>
      inner.embed(scrubResidualCredentials(scrubForEgress(text))),
  };
}

/** Adopter config for the reference guarded cloud embedder — validated `.strict()` at the boundary. */
const CloudEmbedConfigSchema = strictObject({
  /** HTTPS embedding endpoint. Non-https (incl. `http:`/`file:`/`data:`) is rejected fail-closed. */
  endpoint: z
    .string()
    .url()
    .refine((u) => {
      try {
        return new URL(u).protocol === "https:";
      } catch {
        return false;
      }
    }, "endpoint must be https"),
  /** Bearer credential for the endpoint — the legitimate egress credential; never logged. */
  apiKey: z.string().min(1),
  /** Model identifier forwarded to the endpoint. */
  model: z.string().min(1),
  /** Fixed embedding width; the returned vector is asserted to this dim (fail-closed). */
  dim: z.number().int().positive(),
  /** Optional request timeout (ms) for the embed fetch; absent ⇒ the `fetchWithTimeout` default. */
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});

/** Boundary-valid cloud-embedder config. */
export type CloudEmbedConfig = z.infer<typeof CloudEmbedConfigSchema>;

/**
 * The embed transport seam. Defaults to `fetchWithTimeout` (the only sanctioned outbound-fetch path
 * on Bun); tests inject a double with the same signature, so CI never makes a live cloud call.
 */
export type EmbedFetch = typeof fetchWithTimeout;

/** The canonical wire response `createCloudEmbedder`'s endpoint must return — strict boundary. */
const EmbedResponseSchema = strictObject({
  embedding: z.array(z.number()),
});

/**
 * Build a reference guarded cloud embedder: it scrubs content (via `guardEmbedder`) BEFORE the body
 * leaves the box, POSTs the scrubbed text over `fetchWithTimeout` (injectable for tests — no live CI
 * call), and validates the response against `config.dim` (a wrong-width vector throws, never silently
 * corrupts the index). The endpoint's response contract is the strict `{ embedding: number[] }` shape;
 * a backend with a different response shape is wired through `guardEmbedder` around its own client.
 *
 * Redaction-safe throughout: nothing logs the content or the `apiKey`, and a failed transport throws
 * an `InternalError` carrying only the HTTP status — never the body, the key, or the input.
 */
export function createCloudEmbedder(
  rawConfig: unknown,
  fetchImpl: EmbedFetch = fetchWithTimeout,
): Embedder {
  const config = parseStrict(CloudEmbedConfigSchema, rawConfig);
  // Reject literal-private destinations synchronously, then resolve again at EVERY request.
  // Configuration-time validation cannot certify a hostname's current addresses.
  assertSafePublicUrl(config.endpoint);
  return guardEmbedder({
    dim: config.dim,
    // `text` is ALREADY scrubbed by the `guardEmbedder` wrapper — scrub-before-egress is structural.
    embed: async (text: string): Promise<number[]> => {
      // Omit `timeoutMs` entirely when unset (exactOptionalPropertyTypes) ⇒ the fetchWithTimeout default.
      const timeout =
        config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs };
      await assertSafePublicUrlResolved(config.endpoint);
      const res = await fetchImpl(
        config.endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({ model: config.model, input: text }),
          // A 3xx to a private host would otherwise re-target the credential-bearing POST past the
          // construction-time check above, which only ever saw the configured origin.
          redirect: "error",
        },
        timeout,
      );
      if (!res.ok) {
        // Status only — never the response body, the key, or the content.
        throw new InternalError("cloud embed request failed", {
          status: res.status,
        });
      }
      const json: unknown = await res.json();
      const { embedding } = parseStrict(EmbedResponseSchema, json);
      assertEmbeddingDim(config.dim, embedding);
      return embedding;
    },
  });
}
