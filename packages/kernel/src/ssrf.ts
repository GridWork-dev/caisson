// SSRF guard (resolve, then pin). ONE home for the outbound-URL safety policy every
// caller-/config-supplied destination shares — the alerting webhook/Slack/Telegram transports
// (@caisson-sh/alerting) and the ai-kit provider baseUrl (@caisson-sh/ai-kit). Both used to carry
// near-identical LITERAL-only denylists that never resolved the hostname, so a public host that
// resolved (or DNS-rebound) to 127.0.0.1 / a private range / 169.254.169.254 (cloud metadata)
// sailed through (Strix vuln-0004, CWE-918). This module keeps the cheap literal check AND adds the
// resolve-time re-check the floor requires.
//
// POLICY: https only · no credentials-in-URL · a private/loopback/link-local/metadata DENYLIST (NOT a
// host allowlist — adopters may point a webhook / self-hosted gateway at ANY public https host).
//
// Two seams, by cost:
//   - `assertSafePublicUrl` (SYNC): parse + https + no-creds + LITERAL-host denylist. Cheap, no DNS —
//     use at the Zod config boundary and as a fast pre-check.
//   - `assertSafePublicUrlResolved` (ASYNC): the sync check THEN a DNS lookup that re-checks EVERY
//     resolved A/AAAA against the denylist. Use at the outbound-fetch seam, where a name is not yet an address.
//
// Because only the ORIGINAL host is rechecked, a followed 3xx redirect to a private host would bypass
// the guard — so every guarded fetch (ssrfGuardedFetch here, and the alerting transports) forces
// `redirect: "error"`; our sinks (webhooks / provider APIs) never legitimately redirect.
//
// The lookup catches a public name that points to a private address. It does not stop a DNS server that
// changes its answer between this lookup and the connection: Bun's fetch() resolves the name a second time
// and offers no way to pin the checked address (oven-sh/bun#27890). Use a network firewall for that.
import { lookup } from "node:dns/promises";
import { ValidationError } from "./errors.ts";
import { fetchWithTimeout, type FetchTimeoutOptions } from "./fetch.ts";

/** Parse a dotted-quad decimal IPv4 literal (strict 4 parts, 0-255 each). */
function parseDottedQuad(
  input: string,
): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(input);
  if (m === null) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

/**
 * Parse an IPv4 literal in dotted-quad, shorthand (1-3 parts), decimal integer, octal (`0...`), or
 * hex (`0x...`) form, following WHATWG URL / `inet_aton` rules so direct callers of
 * `isPrivateAddress` get the same canonicalization `new URL()` applies.
 */
function parseIpv4(input: string): [number, number, number, number] | null {
  const parts = input.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (part.length === 0) return null;
    let value: number;
    if (/^0x[0-9a-f]+$/.test(part)) {
      value = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      value = Number.parseInt(part, 8);
    } else if (/^(?:0|[1-9][0-9]*)$/.test(part)) {
      value = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isSafeInteger(value) || value > 0xffffffff) return null;
    nums.push(value);
  }
  const lastIndex = nums.length - 1;
  for (let i = 0; i < lastIndex; i += 1) {
    if (nums[i]! > 255) return null;
  }
  const maxLast = 256 ** (5 - nums.length);
  if (nums[lastIndex]! >= maxLast) return null;
  let ip = nums[lastIndex]!;
  for (let i = 0; i < lastIndex; i += 1) {
    ip += nums[i]! * 256 ** (3 - i);
  }
  return [(ip >>> 24) & 255, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255];
}

/** Parse a bare IPv6 literal (supporting `::` compression and trailing embedded IPv4) into 8 u16 words. */
function parseIpv6(raw: string): number[] | null {
  let normalized = raw;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const octets = parseDottedQuad(normalized.slice(lastColon + 1));
    if (octets === null) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (part === "") return [];
    const words: number[] = [];
    for (const token of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      words.push(Number.parseInt(token, 16));
    }
    return words;
  };

  const left = parseGroup(halves[0]!);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroup(halves[1]!);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv4Octets(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  return (
    a === 0 || // 0.0.0.0/8 (incl. 0.0.0.0)
    a === 10 || // 10/8 private
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT (Tailscale tailnet; Alibaba Cloud metadata sits inside it)
    a === 127 || // 127/8 loopback
    (a === 169 && b === 254) || // 169.254/16 link-local (incl. cloud metadata 169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 TEST-NET-1 documentation
    (a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 deprecated 6to4 relay anycast
    (a === 192 && b === 168) || // 192.168/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15 benchmarking (non-routable)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2 documentation
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3 documentation
    a >= 224 // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255 broadcast
  );
}

/** True when the last dot-separated label is a numeric/hex token (WHATWG "ends in a number"). */
function endsInNumber(host: string): boolean {
  const lastLabel = host.slice(host.lastIndexOf(".") + 1);
  return /^(?:[0-9]+|0x[0-9a-f]*)$/.test(lastLabel);
}

function isPrivateIpv6Words(w: readonly number[]): boolean {
  const w0 = w[0]!;
  const w1 = w[1]!;
  const w2 = w[2]!;
  const w3 = w[3]!;
  const w4 = w[4]!;
  const w5 = w[5]!;
  const w6 = w[6]!;
  const w7 = w[7]!;
  // 64:ff9b::/96 — well-known NAT64 (RFC 6052, globally reachable via DNS64): judge the embedded IPv4.
  if (
    w0 === 0x0064 &&
    w1 === 0xff9b &&
    w2 === 0 &&
    w3 === 0 &&
    w4 === 0 &&
    w5 === 0
  ) {
    return isPrivateIpv4Octets([
      (w6 >>> 8) & 0xff,
      w6 & 0xff,
      (w7 >>> 8) & 0xff,
      w7 & 0xff,
    ]);
  }
  // Refuse every IPv6 address outside global unicast 2000::/3 (covers ::/96, ::ffff:0:0/96,
  // ::ffff:0:0:0/96, 64:ff9b:1::/48, 100::/64, 100:0:0:1::/64, 5f00::/16, fc00::/7, fe80::/10,
  // fec0::/10, ff00::/8, and all unallocated/reserved space).
  if ((w0 & 0xe000) !== 0x2000) {
    return true;
  }
  // Special non-public / transition blocks inside 2000::/3:
  // 2001::/23 — IETF protocol assignments (Teredo 2001::/32, benchmarking 2001:2::/48, ORCHIDv2, etc.)
  if (w0 === 0x2001 && (w1 & 0xfe00) === 0x0000) {
    return true;
  }
  // 2001:db8::/32 — documentation (RFC 3849)
  if (w0 === 0x2001 && w1 === 0x0db8) {
    return true;
  }
  // 2002::/16 — 6to4 tunneling (RFC 3056)
  if (w0 === 0x2002) {
    return true;
  }
  // 3fff::/20 — documentation (RFC 9637)
  if (w0 === 0x3fff && (w1 & 0xf000) === 0x0000) {
    return true;
  }
  return false;
}

/**
 * True if `hostname` (as returned by `URL.hostname`, or a resolved A/AAAA literal) is a
 * loopback/private/link-local/metadata address. Trailing dots, IPv6 zone IDs (`%zone`), and
 * decimal/octal/hex/short-form IPv4 spellings are normalized here as well as by the WHATWG URL
 * parser. IPv6 arrives bracketed from `URL.hostname` and bare from `dns.lookup`, so both forms are
 * handled.
 */
export function isPrivateAddress(hostname: string): boolean {
  let host = hostname.toLowerCase();
  // Strip IPv6 brackets (present on URL.hostname, absent on a dns.lookup result).
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes(":")) {
    // Strip IPv6 zone ID (%eth0 / %lo / %25lo) before parsing.
    const zoneIdx = host.indexOf("%");
    if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
    const words = parseIpv6(host);
    // Fail closed on any malformed colon-containing literal.
    if (words === null) return true;
    return isPrivateIpv6Words(words);
  }
  // Strip trailing DNS root dot(s) before checking localhost/.local and IPv4.
  let end = host.length;
  while (end > 0 && host[end - 1] === ".") end -= 1;
  host = host.slice(0, end);
  if (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  const octets = parseIpv4(host);
  if (octets !== null) return isPrivateIpv4Octets(octets);
  // Fail closed when the last label looks like a number (e.g. 127.0.0.08, 10.0.0.256).
  return endsInNumber(host);
}

/**
 * SYNC guard: parse `raw`, require https, reject credentials-in-URL, reject a LITERAL private/loopback
 * host. Cheap (no DNS). Returns the parsed URL so a caller can reuse the hostname.
 *
 * @throws ValidationError on a malformed URL, a non-https scheme, credentials in the URL, or a
 *   private-range / localhost / `.local` LITERAL host.
 */
export function assertSafePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("URL rejected: malformed URL");
  }
  if (url.protocol !== "https:") {
    // https only — blocks http:, and data:/file:/javascript: smuggling. Never auto-prepend a scheme.
    throw new ValidationError("URL rejected: non-https scheme", {
      scheme: url.protocol,
    });
  }
  if (url.username !== "" || url.password !== "") {
    throw new ValidationError("URL rejected: credentials in URL");
  }
  if (isPrivateAddress(url.hostname)) {
    throw new ValidationError("URL rejected: private/loopback host", {
      host: url.hostname,
    });
  }
  return url;
}

/**
 * ASYNC re-check: resolve `hostname` and reject if ANY resolved address is private/loopback/link-local/
 * metadata. This catches a public name that points to a private address. It does not stop a DNS server
 * that changes its answer between this lookup and the connection. Use a network firewall for that.
 *
 * @throws ValidationError if resolution fails or any resolved address is private.
 */
export async function assertResolvedHostPublic(
  hostname: string,
): Promise<void> {
  const target =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  let addresses: { address: string }[];
  try {
    addresses = await lookup(target, { all: true });
  } catch {
    // Fail closed: a name we cannot resolve is not a name we send tenant/operator data to.
    throw new ValidationError("URL rejected: host did not resolve");
  }
  if (addresses.length === 0) {
    // Fail closed: a lookup that succeeds but returns nothing must NOT skip the loop and pass — an
    // empty answer is unverifiable, not public.
    throw new ValidationError("URL rejected: host did not resolve");
  }
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new ValidationError(
        "URL rejected: host resolves to a private address",
        { host: hostname },
      );
    }
  }
}

/**
 * ASYNC full guard for an outbound-fetch seam: the sync {@link assertSafePublicUrl} check THEN the
 * {@link assertResolvedHostPublic} DNS re-check. Use immediately before an outbound fetch to a
 * caller-/config-supplied URL.
 */
export async function assertSafePublicUrlResolved(raw: string): Promise<void> {
  const url = assertSafePublicUrl(raw);
  await assertResolvedHostPublic(url.hostname);
}

/**
 * A `fetch`-shaped wrapper that runs the full async SSRF guard on the request URL before delegating
 * to {@link fetchWithTimeout} (never bare `fetch`). This is the seam for a client whose outbound
 * call we don't own (the Vercel AI SDK adapters accept a custom `fetch`), so a config-supplied
 * provider `baseUrl` gets the same resolve-time re-check the alerting transports apply at their own
 * fetch call. Typed to the AI SDK's `FetchFunction` shape (a plain `(input, init) =>
 * Promise<Response>`), NOT `typeof fetch` — the latter also requires a `preconnect` method a
 * wrapper has no business implementing.
 *
 * The `fetchWithTimeout` guard bounds time-to-headers (its timer clears once `fetch()` resolves on header
 * receipt), so a long-lived streaming LLM body is NOT truncated — only a hung/slow connect is; the
 * caller's own signal is merged, not dropped. `redirect: "error"` is forced: only the ORIGINAL host is
 * resolve-rechecked, so following a 3xx would let a public host we cleared redirect the request to a
 * private/metadata host AFTER the check — the classic SSRF-guard bypass. Our sinks (webhooks / provider
 * APIs) return 2xx and never legitimately redirect, so refusing is safe and closes the vector entirely.
 */
export const ssrfGuardedFetch = async (
  input: string | URL | Request,
  init?: RequestInit,
  // Optional deadline override: a caller that owns a configured timeout (the ai-kit provider
  // transport's 60s floor) threads it here; omitted → fetchWithTimeout's 10s default. A third
  // optional param stays assignable to the AI SDK's two-arg `FetchFunction` shape.
  timeout?: FetchTimeoutOptions,
): Promise<Response> => {
  const target =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  await assertSafePublicUrlResolved(target);
  return fetchWithTimeout(input, { ...init, redirect: "error" }, timeout);
};
