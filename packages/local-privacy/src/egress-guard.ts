// src/privacy/egress-guard.ts — the runtime EGRESS GUARD that enforces the privacy policy
// (`policy.ts`) on every outbound request.
//
// It WRAPS the kernel `fetchWithTimeout` — the single audited outbound chokepoint (the native
// `AbortSignal.timeout` is forbidden on Bun) — and refuses to forward a request unless the policy
// allowlists the host. The decision is the same `assertAllowed` whether a caller fetches directly
// (`.fetch`) or installs the guard as another runtime's outbound hook (`.guardedFetch`, the shape
// transformers.js's `env.fetch` accepts — so the on-device model loader and the rented backend
// route through this guard verbatim).
//
// FAIL-CLOSED-TO-OFFLINE is the whole point:
//   - empty allowlist ⇒ EVERY host blocked (zero egress);
//   - a non-allowlisted host ⇒ blocked — there is NO silent fallback to a hosted provider;
//   - a non-https scheme ⇒ blocked (no `http:`, `data:`, `file:`, `javascript:` egress);
//   - a malformed URL ⇒ blocked;
//   - a redirect ⇒ its target passes the same check before any request goes there;
//   - the block is raised BEFORE `fetchWithTimeout` is ever reached, so no socket is opened and no
//     bytes leave the device. Error `details` carry only the host + scheme — never the full URL,
//     whose path/query could hold a token or PII.
import { AuthzError, ValidationError } from "@caisson-sh/kernel/browser";
import { fetchWithTimeout } from "@caisson-sh/kernel/fetch";
import type { FetchTimeoutOptions } from "@caisson-sh/kernel/fetch";
import { PrivacyDecisionGuard } from "./decision-guard.ts";
import type { PrivacyPolicy, SanctionedSinkKind } from "./policy.ts";

/** The outbound fetch signature another runtime (e.g. transformers.js `env.fetch`) can install. */
export type GuardedFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** The statuses `fetch` treats as a redirect, and how many of them in a row are followed. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);
const MAX_REDIRECTS = 10;
/** Header names that can carry a credential. They are not sent on to another origin. */
const CREDENTIAL_HEADER =
  /auth|cookie|key|secret|token|credential|signature|session|pass(?:wd|word)/i;

/** What a `Request` can carry besides method, headers, body, signal and redirect mode. */
const REQUEST_SETTINGS = [
  "cache",
  "credentials",
  "integrity",
  "keepalive",
  "mode",
  "referrer",
  "referrerPolicy",
] as const;

/**
 * Send a request and follow its redirects one at a time: `check` has to admit each target before
 * anything is sent to it. A caller that asks for `redirect: "error"` or `"manual"` keeps that.
 *
 * Only GET and HEAD are followed. Any other method would have to send its body, or silently turn into a
 * GET, at an address the caller did not name.
 */
async function sendFollowingChecked(
  first: URL,
  init: RequestInit,
  check: (target: URL) => URL,
  send: (url: URL, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  if (init.redirect === "error" || init.redirect === "manual") {
    return send(first, init);
  }
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  let url = first;
  let next = init;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await send(url, { ...next, redirect: "manual" });
    // A browser hides the target of a redirect, so there it cannot be checked.
    const hidden = response.type === "opaqueredirect";
    const location = response.headers.get("location");
    if (!hidden && !REDIRECT_STATUSES.has(response.status)) return response;
    if (!hidden && location === null) return response;
    await response.body?.cancel();
    if (location === null || (method !== "GET" && method !== "HEAD")) {
      throw new AuthzError("egress blocked: redirect not followed", {
        host: url.hostname,
        method,
      });
    }
    let target: URL;
    try {
      target = new URL(location, url);
    } catch {
      throw new ValidationError("egress blocked: malformed redirect target");
    }
    check(target);
    if (target.origin !== url.origin) {
      for (const name of [...headers.keys()]) {
        if (CREDENTIAL_HEADER.test(name)) headers.delete(name);
      }
    }
    url = target;
    next = { ...init, headers };
  }
  throw new AuthzError("egress blocked: too many redirects", {
    host: first.hostname,
  });
}

/**
 * Enforces a {@link PrivacyPolicy} on outbound requests. Construct once per policy; the resolved
 * host → sink-kind map is built at construction so each check is an O(1) exact lookup.
 */
export class EgressGuard extends PrivacyDecisionGuard {
  /**
   * Guarded outbound fetch: assert the host is allowlisted, THEN route through the kernel
   * `fetchWithTimeout`. The policy check runs first, so a blocked request never reaches the network.
   * Every redirect target is checked the same way.
   */
  async fetch(
    input: string | URL,
    init: RequestInit = {},
    options?: FetchTimeoutOptions,
  ): Promise<Response> {
    return sendFollowingChecked(
      this.assertAllowed(input),
      init,
      (target) => this.assertAllowed(target),
      (url, hop) => fetchWithTimeout(url, hop, options),
    );
  }

  /**
   * {@link fetch}, but purpose-bound: the host must be allowlisted for `kind` specifically
   * ({@link assertAllowedFor}) before any socket opens. The credentialed rented-backend transports
   * (both the first-party and OpenRouter wires) route every request here so a Bearer header can
   * never reach a host sanctioned for a different purpose. Delegates to {@link fetch} after the
   * kind gate, so `fetch` stays the ONE outbound seam (tests double it; the re-run of
   * `assertAllowed` inside is an O(1) lookup). A redirect target has to be listed for `kind` too.
   */
  async fetchAs(
    kind: SanctionedSinkKind,
    input: string | URL,
    init: RequestInit = {},
    options?: FetchTimeoutOptions,
  ): Promise<Response> {
    return sendFollowingChecked(
      this.assertAllowedFor(input, kind),
      init,
      (target) => this.assertAllowedFor(target, kind),
      (url, hop) => this.fetch(url, hop, options),
    );
  }

  /**
   * The guard as a {@link GuardedFetch} — the `(input, init) => Promise<Response>` shape another
   * runtime can install as its sole outbound hook (e.g. transformers.js `env.fetch`; the rented
   * backend transport), so that runtime cannot egress out-of-band. A `Request` is sent as it is: its
   * method, headers, body, signal, redirect mode and the settings for credentials, cache and referrer
   * all count.
   */
  readonly guardedFetch: GuardedFetch = async (input, init) => {
    if (typeof input === "string" || input instanceof URL) {
      return this.fetch(input, init);
    }
    const url = this.assertAllowed(input.url);
    const request = new Request(input, init);
    const { method, headers, signal, redirect } = request;
    const copy: RequestInit = { method, headers, signal, redirect };
    for (const setting of REQUEST_SETTINGS) {
      const value: unknown = Reflect.get(request, setting);
      // `fetch` refuses the mode of a page navigation; its default is the right one here.
      if (value !== undefined && value !== "navigate") {
        Reflect.set(copy, setting, value);
      }
    }
    if (method !== "GET" && method !== "HEAD") {
      const body = await request.arrayBuffer();
      // No body and an empty body are not the same: many servers refuse a DELETE that has one.
      if (body.byteLength > 0 || request.body) copy.body = body;
    }
    return this.fetch(url, copy);
  };
}

/** Construct an {@link EgressGuard} for `policy`. */
export function createEgressGuard(policy: PrivacyPolicy): EgressGuard {
  return new EgressGuard(policy);
}
