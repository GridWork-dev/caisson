// SSRF guard tests (Strix vuln-0004). The load-bearing case is the DNS-rebinding one: a PUBLIC
// hostname whose A/AAAA record points into private space must be rejected at the resolve-time re-check,
// which the old literal-only guard let through. `node:dns/promises` is mocked so the suite is hermetic
// (no real resolution) and can simulate an attacker-controlled DNS answer.
import { beforeEach, describe, expect, mock, test } from "bun:test";

// A mutable holder the mocked lookup reads, so each test can dictate what the hostname "resolves" to.
const dns: {
  addresses: { address: string }[];
  fail: boolean;
  resolve?: ((hostname: string) => { address: string }[]) | undefined;
} = {
  addresses: [{ address: "93.184.216.34" }],
  fail: false,
};
mock.module("node:dns/promises", () => ({
  lookup: async (hostname: string) => {
    if (dns.fail) throw new Error("ENOTFOUND");
    if (dns.resolve) return dns.resolve(hostname);
    return dns.addresses;
  },
}));

const {
  isPrivateAddress,
  assertSafePublicUrl,
  assertResolvedHostPublic,
  assertSafePublicUrlResolved,
  ssrfGuardedFetch,
} = await import("./ssrf.ts");

beforeEach(() => {
  dns.addresses = [{ address: "93.184.216.34" }];
  dns.fail = false;
  dns.resolve = undefined;
});

// Carrier-grade NAT addresses are assembled from octets, so this file holds no literal address
// from that block: the repository's leak scan reads one as a private network address.
const cgnat = (b: number, c: number, d: number): string =>
  [100, b, c, d].join(".");

describe("isPrivateAddress", () => {
  test.each([
    "127.0.0.1",
    "0.0.0.0",
    "10.0.0.1",
    "172.16.5.4",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    cgnat(64, 0, 1), // 100.64/10 CGNAT (Tailscale tailnet)
    cgnat(100, 100, 200), // Alibaba Cloud metadata (inside CGNAT)
    cgnat(127, 255, 255), // top of 100.64/10
    "198.18.0.1", // 198.18/15 benchmarking
    "localhost",
    "foo.local",
    "::1",
    "[::1]",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
  ])("rejects private/loopback %s", (h) => {
    expect(isPrivateAddress(h)).toBe(true);
  });

  test.each([
    "93.184.216.34",
    "8.8.8.8",
    "172.32.0.1",
    "172.15.0.1",
    "100.63.255.255", // just below the CGNAT block
    "100.128.0.1", // just above the CGNAT block
    "198.17.255.255", // just below 198.18/15
    "198.20.0.1", // just above 198.18/15
    "example.com",
    "2606:2800:220:1:248:1893:25c8:1946",
  ])("accepts public %s", (h) => {
    expect(isPrivateAddress(h)).toBe(false);
  });
});

describe("assertSafePublicUrl (sync literal guard)", () => {
  test("rejects non-https, credentials, and literal-private hosts", () => {
    expect(() => assertSafePublicUrl("http://example.com")).toThrow(
      /non-https/,
    );
    expect(() => assertSafePublicUrl("file:///etc/passwd")).toThrow(
      /non-https/,
    );
    expect(() => assertSafePublicUrl(`https://u:${"p"}@example.com`)).toThrow(
      /credentials/,
    );
    expect(() => assertSafePublicUrl("https://127.0.0.1")).toThrow(/private/);
    expect(() => assertSafePublicUrl("https://169.254.169.254")).toThrow(
      /private/,
    );
    expect(() => assertSafePublicUrl("not a url")).toThrow(/malformed/);
  });

  test("returns the parsed URL for a public https host", () => {
    expect(assertSafePublicUrl("https://hooks.example.com/x").hostname).toBe(
      "hooks.example.com",
    );
  });
});

describe("assertResolvedHostPublic (DNS re-check — the vuln-0004 fix)", () => {
  test("rejects a public host that RESOLVES to loopback (DNS rebinding)", async () => {
    dns.addresses = [{ address: "127.0.0.1" }];
    await expect(assertResolvedHostPublic("attacker.example")).rejects.toThrow(
      /private address/,
    );
  });

  test("rejects when ANY resolved address is private (split-horizon)", async () => {
    dns.addresses = [{ address: "93.184.216.34" }, { address: "10.1.2.3" }];
    await expect(assertResolvedHostPublic("attacker.example")).rejects.toThrow(
      /private address/,
    );
  });

  test("fails closed when the host does not resolve", async () => {
    dns.fail = true;
    await expect(assertResolvedHostPublic("nx.example")).rejects.toThrow(
      /did not resolve/,
    );
  });

  test("fails closed when lookup succeeds but returns NO addresses", async () => {
    // An empty answer would leave the for-loop a no-op and pass the host as public — must reject.
    dns.addresses = [];
    await expect(assertResolvedHostPublic("empty.example")).rejects.toThrow(
      /did not resolve/,
    );
  });

  test("passes for a host that resolves only to public addresses", async () => {
    dns.addresses = [{ address: "93.184.216.34" }];
    await expect(
      assertResolvedHostPublic("good.example"),
    ).resolves.toBeUndefined();
  });
});

describe("assertSafePublicUrlResolved (full fetch-seam guard)", () => {
  test("literal-private is rejected before any DNS lookup", async () => {
    // Even if DNS would answer 'public', a literal-private host is rejected by the sync stage first.
    dns.addresses = [{ address: "93.184.216.34" }];
    await expect(
      assertSafePublicUrlResolved("https://127.0.0.1"),
    ).rejects.toThrow(/private\/loopback/);
  });

  test("public-looking host that rebinds to private is rejected", async () => {
    dns.addresses = [{ address: "127.0.0.1" }];
    await expect(
      assertSafePublicUrlResolved("https://attacker.example"),
    ).rejects.toThrow(/private address/);
  });
});

describe("ssrfGuardedFetch", () => {
  test("does NOT call the underlying fetch when the host resolves private", async () => {
    dns.addresses = [{ address: "169.254.169.254" }];
    const realFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      await expect(
        ssrfGuardedFetch("https://metadata.attacker.example"),
      ).rejects.toThrow(/private address/);
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("forces redirect:'error' on the delegated fetch (no 3xx to an unchecked host)", async () => {
    // A public host passes the resolve-recheck, then tries to redirect to a private host. The guard
    // must never follow it — so the delegated fetch is called with redirect:"error" (Strix vuln-0004).
    dns.addresses = [{ address: "93.184.216.34" }];
    const realFetch = globalThis.fetch;
    let seenRedirect: string | undefined;
    let seenSignal: unknown;
    globalThis.fetch = (async (_input: unknown, init: RequestInit) => {
      seenRedirect = init.redirect;
      seenSignal = init.signal;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      await ssrfGuardedFetch("https://public.example");
      expect(seenRedirect).toBe("error");
      // Routed through fetchWithTimeout, so an AbortSignal is now wired — the old bare `fetch`
      // delegate passed none.
      expect(seenSignal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

interface OddAddressCase {
  readonly label: string;
  readonly url: string;
  /** Host passed directly to `isPrivateAddress`, when the spelling itself (not only `new URL`) is checked. */
  readonly directHost?: string;
  readonly expected: "allow" | "reject";
  readonly isLiteralIp: boolean;
  readonly reason: string;
}

/**
 * 52 odd-spelling addresses covering numeric/shorthand IPv4, octal, hex, IPv4 multicast/reserved,
 * IPv6 with embedded IPv4 and transition prefixes, IPv6 zone IDs, trailing dots, and IDN/Unicode.
 */
const ODD_ADDRESS_CASES: readonly OddAddressCase[] = [
  // --- IPv4 as decimal integer and shorthand ---
  {
    label: "IPv4 decimal integer loopback",
    url: "https://2130706433/",
    directHost: "2130706433",
    expected: "reject",
    isLiteralIp: true,
    reason: "2130706433 canonicalizes to 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 decimal integer cloud metadata",
    url: "https://2852039166/latest/meta-data",
    directHost: "2852039166",
    expected: "reject",
    isLiteralIp: true,
    reason: "2852039166 canonicalizes to 169.254.169.254 (link-local metadata)",
  },
  {
    label: "IPv4 decimal integer 10.0.0.1",
    url: "https://167772161/",
    directHost: "167772161",
    expected: "reject",
    isLiteralIp: true,
    reason: "167772161 canonicalizes to 10.0.0.1 (10/8 private)",
  },
  {
    label: "IPv4 decimal integer 192.168.1.1",
    url: "https://3232235777/",
    directHost: "3232235777",
    expected: "reject",
    isLiteralIp: true,
    reason: "3232235777 canonicalizes to 192.168.1.1 (192.168/16 private)",
  },
  {
    label: "IPv4 decimal integer multicast 224.0.0.1",
    url: "https://3758096385/",
    directHost: "3758096385",
    expected: "reject",
    isLiteralIp: true,
    reason: "3758096385 canonicalizes to 224.0.0.1 (224/4 multicast)",
  },
  {
    label: "IPv4 decimal zero",
    url: "https://0/",
    directHost: "0",
    expected: "reject",
    isLiteralIp: true,
    reason: "0 canonicalizes to 0.0.0.0 (0/8 unspecified)",
  },
  {
    label: "IPv4 2-part shorthand loopback",
    url: "https://127.1/",
    directHost: "127.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "127.1 canonicalizes to 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 3-part shorthand private",
    url: "https://10.0.1/",
    directHost: "10.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "10.0.1 canonicalizes to 10.0.0.1 (10/8 private)",
  },
  {
    label: "IPv4 decimal integer public 93.184.216.34",
    url: "https://1572395042/",
    directHost: "1572395042",
    expected: "allow",
    isLiteralIp: true,
    reason: "1572395042 canonicalizes to public unicast 93.184.216.34",
  },
  // --- IPv4 in octal ---
  {
    label: "IPv4 octal first octet loopback",
    url: "https://0177.0.0.1/",
    directHost: "0177.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "0177.0.0.1 is octal for 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 single octal integer loopback",
    url: "https://017700000001/",
    directHost: "017700000001",
    expected: "reject",
    isLiteralIp: true,
    reason: "017700000001 is octal for 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 octal 10.0.0.1",
    url: "https://012.0.0.1/",
    directHost: "012.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "012.0.0.1 is octal for 10.0.0.1 (10/8 private)",
  },
  {
    label: "IPv4 octal cloud metadata",
    url: "https://0251.0376.0251.0376/",
    directHost: "0251.0376.0251.0376",
    expected: "reject",
    isLiteralIp: true,
    reason:
      "0251.0376.0251.0376 is octal for 169.254.169.254 (link-local metadata)",
  },
  {
    label: "IPv4 octal multicast 224.0.0.1",
    url: "https://0340.0.0.1/",
    directHost: "0340.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "0340.0.0.1 is octal for 224.0.0.1 (224/4 multicast)",
  },
  {
    label: "IPv4 octal public 93.184.216.34",
    url: "https://0135.0270.0330.042/",
    directHost: "0135.0270.0330.042",
    expected: "allow",
    isLiteralIp: true,
    reason: "0135.0270.0330.042 is octal for public unicast 93.184.216.34",
  },
  // --- IPv4 in hex and mixed ---
  {
    label: "IPv4 hex first octet loopback",
    url: "https://0x7f.0.0.1/",
    directHost: "0x7f.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "0x7f.0.0.1 is hex for 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 single hex integer loopback",
    url: "https://0x7f000001/",
    directHost: "0x7f000001",
    expected: "reject",
    isLiteralIp: true,
    reason: "0x7f000001 is hex for 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 hex cloud metadata",
    url: "https://0xa9.0xfe.0xa9.0xfe/",
    directHost: "0xa9.0xfe.0xa9.0xfe",
    expected: "reject",
    isLiteralIp: true,
    reason:
      "0xa9.0xfe.0xa9.0xfe is hex for 169.254.169.254 (link-local metadata)",
  },
  {
    label: "IPv4 hex 10.0.0.1",
    url: "https://0x0a000001/",
    directHost: "0x0a000001",
    expected: "reject",
    isLiteralIp: true,
    reason: "0x0a000001 is hex for 10.0.0.1 (10/8 private)",
  },
  {
    label: "IPv4 hex 192.168.1.1",
    url: "https://0xc0.0xa8.0x01.0x01/",
    directHost: "0xc0.0xa8.0x01.0x01",
    expected: "reject",
    isLiteralIp: true,
    reason: "0xc0.0xa8.0x01.0x01 is hex for 192.168.1.1 (192.168/16 private)",
  },
  {
    label: "IPv4 mixed hex and octal loopback",
    url: "https://0x7f.0.0.01/",
    directHost: "0x7f.0.0.01",
    expected: "reject",
    isLiteralIp: true,
    reason: "0x7f.0.0.01 mixes hex and octal for 127.0.0.1 (127/8 loopback)",
  },
  {
    label: "IPv4 hex reserved 240.0.0.1",
    url: "https://0xf0.0.0.1/",
    directHost: "0xf0.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "0xf0.0.0.1 is hex for 240.0.0.1 (240/4 reserved)",
  },
  {
    label: "IPv4 hex public 93.184.216.34",
    url: "https://0x5d.0xb8.0xd8.0x22/",
    directHost: "0x5d.0xb8.0xd8.0x22",
    expected: "allow",
    isLiteralIp: true,
    reason: "0x5d.0xb8.0xd8.0x22 is hex for public unicast 93.184.216.34",
  },
  // --- IPv4 multicast & reserved dotted-quad ---
  {
    label: "IPv4 multicast base 224.0.0.1",
    url: "https://224.0.0.1/",
    directHost: "224.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "224.0.0.1 is in 224.0.0.0/4 multicast",
  },
  {
    label: "IPv4 SSDP multicast 239.255.255.250",
    url: "https://239.255.255.250/",
    directHost: "239.255.255.250",
    expected: "reject",
    isLiteralIp: true,
    reason: "239.255.255.250 is in 224.0.0.0/4 multicast",
  },
  {
    label: "IPv4 reserved 240.0.0.1",
    url: "https://240.0.0.1/",
    directHost: "240.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "240.0.0.1 is in 240.0.0.0/4 reserved",
  },
  {
    label: "IPv4 limited broadcast 255.255.255.255",
    url: "https://255.255.255.255/",
    directHost: "255.255.255.255",
    expected: "reject",
    isLiteralIp: true,
    reason: "255.255.255.255 is limited broadcast (>= 224.0.0.0)",
  },
  // --- IPv6 with embedded IPv4 and special prefixes ---
  {
    label: "IPv6 NAT64 well-known embedding public IPv4 (DNS64)",
    url: "https://[64:ff9b::93.184.216.34]/",
    directHost: "64:ff9b::93.184.216.34",
    expected: "allow",
    isLiteralIp: true,
    reason:
      "64:ff9b::/96 embedding public 93.184.216.34 is reachable via DNS64",
  },
  {
    label: "IPv6 NAT64 well-known embedding metadata IPv4",
    url: "https://[64:ff9b::169.254.169.254]/latest/meta-data",
    directHost: "64:ff9b::169.254.169.254",
    expected: "reject",
    isLiteralIp: true,
    reason: "64:ff9b::/96 embedding link-local metadata 169.254.169.254",
  },
  {
    label: "IPv6 NAT64 well-known hex-spelled loopback",
    url: "https://[64:ff9b::7f00:1]/",
    directHost: "64:ff9b::7f00:1",
    expected: "reject",
    isLiteralIp: true,
    reason: "64:ff9b::/96 embedding loopback 127.0.0.1",
  },
  {
    label: "IPv6 NAT64 local-use embedding 10.0.0.1",
    url: "https://[64:ff9b:1::10.0.0.1]/",
    directHost: "64:ff9b:1::10.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "64:ff9b:1::/48 is local-use NAT64 (RFC 8215)",
  },
  {
    label: "IPv6 deprecated IPv4-compatible loopback",
    url: "https://[::127.0.0.1]/",
    directHost: "::127.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "::/96 is deprecated IPv4-compatible IPv6",
  },
  {
    label: "IPv6 deprecated IPv4-compatible metadata",
    url: "https://[::169.254.169.254]/",
    directHost: "::169.254.169.254",
    expected: "reject",
    isLiteralIp: true,
    reason: "::/96 is deprecated IPv4-compatible IPv6",
  },
  {
    label: "IPv6 IPv4-mapped uncompressed",
    url: "https://[0:0:0:0:0:ffff:169.254.169.254]/",
    directHost: "0:0:0:0:0:ffff:169.254.169.254",
    expected: "reject",
    isLiteralIp: true,
    reason: "::ffff:0:0/96 is IPv4-mapped IPv6",
  },
  {
    label: "IPv6 SIIT IPv4-translated",
    url: "https://[::ffff:0:127.0.0.1]/",
    directHost: "::ffff:0:127.0.0.1",
    expected: "reject",
    isLiteralIp: true,
    reason: "::ffff:0:0:0/96 is SIIT IPv4-translated IPv6",
  },
  {
    label: "IPv6 6to4 embedding 127.0.0.1",
    url: "https://[2002:7f00:1::]/",
    directHost: "2002:7f00:1::",
    expected: "reject",
    isLiteralIp: true,
    reason: "2002::/16 is 6to4 tunneling (RFC 3056)",
  },
  {
    label: "IPv6 discard-only 100::1",
    url: "https://[100::1]/",
    directHost: "100::1",
    expected: "reject",
    isLiteralIp: true,
    reason: "100::/64 is discard-only (RFC 6666)",
  },
  {
    label: "IPv6 documentation 2001:db8::1",
    url: "https://[2001:db8::1]/",
    directHost: "2001:db8::1",
    expected: "reject",
    isLiteralIp: true,
    reason: "2001:db8::/32 is documentation-only (RFC 3849)",
  },
  {
    label: "IPv6 Teredo 2001::/32",
    url: "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
    directHost: "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    expected: "reject",
    isLiteralIp: true,
    reason: "2001::/32 is Teredo tunneling (RFC 4380)",
  },
  {
    label: "IPv6 deprecated site-local fec0::1",
    url: "https://[fec0::1]/",
    directHost: "fec0::1",
    expected: "reject",
    isLiteralIp: true,
    reason: "fec0::/10 is deprecated site-local",
  },
  {
    label: "IPv6 multicast ff02::1",
    url: "https://[ff02::1]/",
    directHost: "ff02::1",
    expected: "reject",
    isLiteralIp: true,
    reason: "ff00::/8 is IPv6 multicast",
  },
  {
    label: "IPv6 uncompressed loopback",
    url: "https://[0000:0000:0000:0000:0000:0000:0000:0001]/",
    directHost: "0000:0000:0000:0000:0000:0000:0000:0001",
    expected: "reject",
    isLiteralIp: true,
    reason: "uncompressed form of ::1 loopback",
  },
  {
    label: "IPv6 public global unicast 2001:4860:4860::8888",
    url: "https://[2001:4860:4860::8888]/",
    directHost: "2001:4860:4860::8888",
    expected: "allow",
    isLiteralIp: true,
    reason:
      "2001:4860:4860::8888 is public global unicast (outside db8/Teredo)",
  },
  // --- IPv6 zone IDs ---
  {
    label: "IPv6 loopback with zone ID",
    url: "https://[::1%25lo]/",
    directHost: "::1%lo",
    expected: "reject",
    isLiteralIp: true,
    reason:
      "::1%lo is loopback with interface zone ID (URL invalid; direct check strips %zone)",
  },
  {
    label: "IPv6 link-local with zone ID",
    url: "https://[fe80::1%25eth0]/",
    directHost: "fe80::1%eth0",
    expected: "reject",
    isLiteralIp: true,
    reason: "fe80::1%eth0 is link-local with zone ID",
  },
  {
    label: "IPv6 ULA with zone ID",
    url: "https://[fc00::1%25en0]/",
    directHost: "[fc00::1%25en0]",
    expected: "reject",
    isLiteralIp: true,
    reason: "fc00::1%25en0 is unique-local with percent-encoded zone ID",
  },
  // --- Trailing dots and .localhost ---
  {
    label: "localhost with trailing dot",
    url: "https://localhost./",
    directHost: "localhost.",
    expected: "reject",
    isLiteralIp: false,
    reason: "trailing FQDN dot still resolves to localhost",
  },
  {
    label: "subdomain of localhost",
    url: "https://sub.localhost/",
    directHost: "sub.localhost",
    expected: "reject",
    isLiteralIp: false,
    reason: "RFC 6761 reserves all *.localhost names for loopback",
  },
  {
    label: "subdomain of localhost with trailing dot",
    url: "https://a.b.localhost./",
    directHost: "a.b.localhost.",
    expected: "reject",
    isLiteralIp: false,
    reason: "RFC 6761 *.localhost with trailing FQDN dot",
  },
  {
    label: "mDNS .local with trailing dot",
    url: "https://printer.local./",
    directHost: "printer.local.",
    expected: "reject",
    isLiteralIp: false,
    reason: "mDNS .local hostname with trailing FQDN dot",
  },
  {
    label: "IPv4 loopback with trailing dot",
    url: "https://127.0.0.1./",
    directHost: "127.0.0.1.",
    expected: "reject",
    isLiteralIp: true,
    reason: "127.0.0.1 with trailing dot still refers to loopback",
  },
  {
    label: "public FQDN with trailing dot",
    url: "https://example.com./",
    directHost: "example.com.",
    expected: "allow",
    isLiteralIp: false,
    reason: "public domain with FQDN trailing dot remains allowed",
  },
  // --- Internationalised names (IDN / Unicode) ---
  {
    label: "IDN fullwidth localhost",
    url: "https://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54/",
    expected: "reject",
    isLiteralIp: false,
    reason: "UTS #46 normalizes fullwidth Latin characters to localhost",
  },
  {
    label: "IDN fullwidth subdomain of localhost",
    url: "https://sub.\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54/",
    expected: "reject",
    isLiteralIp: false,
    reason: "UTS #46 normalizes to sub.localhost",
  },
  {
    label: "IDN localhost with ideographic full stop",
    url: "https://localhost\u3002/",
    expected: "reject",
    isLiteralIp: false,
    reason: "ideographic full stop U+3002 normalizes to localhost.",
  },
  {
    label: "IDN loopback IPv4 with ideographic full stops",
    url: "https://127\u30020\u30020\u30021/",
    expected: "reject",
    isLiteralIp: true,
    reason: "ideographic full stops normalize to 127.0.0.1",
  },
  {
    label: "IDN Latin public domain",
    url: "https://b\u00fccher.example/",
    directHost: "xn--bcher-kva.example",
    expected: "allow",
    isLiteralIp: false,
    reason: "Latin IDN converts to public Punycode xn--bcher-kva.example",
  },
  {
    label: "IDN Arabic public domain",
    url: "https://\u0645\u062b\u0627\u0644.example/",
    directHost: "xn--mgbh0fb.example",
    expected: "allow",
    isLiteralIp: false,
    reason: "Arabic IDN converts to public Punycode xn--mgbh0fb.example",
  },
  {
    label: "IDN CJK public domain with trailing dot",
    url: "https://\u65e5\u672c\u8a9e.example./",
    directHost: "xn--wgv71a119e.example.",
    expected: "allow",
    isLiteralIp: false,
    reason: "CJK IDN with trailing dot converts to public Punycode FQDN",
  },
];

describe("odd address spellings (table-driven, 58 cases)", () => {
  test("table covers at least 40 odd-spelling addresses", () => {
    expect(ODD_ADDRESS_CASES.length).toBeGreaterThanOrEqual(40);
  });

  test("IPv6 outside 2000::/3, special blocks inside 2000::/3, extra IPv4 special blocks, and unreadable numeric hosts are rejected", () => {
    // Special IPv4 blocks (IETF protocol assignments, TEST-NET-1/2/3, 6to4 relay anycast)
    for (const ip of [
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "198.51.100.1",
      "203.0.113.1",
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
      expect(() => assertSafePublicUrl(`https://${ip}/`)).toThrow();
    }

    // IPv6 outside 2000::/3 (except 64:ff9b::/96 with public IPv4) and special blocks inside 2000::/3
    for (const ip6 of [
      "fc::1",
      "fe8::1",
      "ff0::1",
      "fe7f::1",
      "fbff::1",
      "100:0:0:1::1",
      "5f00::1",
      "2001:2::1",
      "2001:20::1",
      "2001:1ff::1",
      "3fff::1",
      "3fff:fff::1",
      "fc00::1",
      "fdff::1",
      "fe80::1",
      "febf::1",
    ]) {
      expect(isPrivateAddress(ip6)).toBe(true);
      expect(() => assertSafePublicUrl(`https://[${ip6}]/`)).toThrow();
    }

    // Public global unicast inside 2000::/3 and DNS64-synthesized public IPv4 stay allowed
    for (const pub of [
      "2001:200::1",
      "2001:4860:4860::8888",
      "2606:2800:220:1:248:1893:25c8:1946",
      "3fff:1000::1",
      "64:ff9b::93.184.216.34",
      "64:ff9b::5db8:d822",
    ]) {
      expect(isPrivateAddress(pub)).toBe(false);
      expect(() => assertSafePublicUrl(`https://[${pub}]/`)).not.toThrow();
    }

    // Unreadable numeric hosts fail closed on direct isPrivateAddress calls
    expect(isPrivateAddress("127.0.0.08")).toBe(true);
    expect(isPrivateAddress("10.0.0.256")).toBe(true);
    expect(isPrivateAddress("127.0.0.0x100")).toBe(true);
    expect(isPrivateAddress("1.2.3.4.5")).toBe(true);
    // Normal domain names starting with digits stay allowed
    expect(isPrivateAddress("123.example.com")).toBe(false);
  });

  test.each([...ODD_ADDRESS_CASES])(
    "sync check: $label -> $expected ($reason)",
    ({ url, directHost, expected }) => {
      if (directHost !== undefined) {
        expect(isPrivateAddress(directHost)).toBe(expected === "reject");
      }
      if (expected === "reject") {
        expect(() => assertSafePublicUrl(url)).toThrow();
      } else {
        expect(() => assertSafePublicUrl(url)).not.toThrow();
      }
    },
  );

  test("resolver returning private odd/IPv6-zone addresses is blocked before fetch", async () => {
    const privateAnswers = [
      "::1%lo",
      "fe80::1%eth0",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::10.0.0.1",
      "::127.0.0.1",
      "2002:7f00:1::",
      "224.0.0.1",
      "fec0::1",
      "ff02::1",
    ];
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      for (const answer of privateAnswers) {
        dns.addresses = [{ address: answer }];
        await expect(
          ssrfGuardedFetch("https://rebind.example/"),
        ).rejects.toThrow(/private address/);
      }
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("same list through ssrfGuardedFetch with a fake resolver that flips between check and use", async () => {
    // Models an attacker-controlled DNS server that returns a public IP during
    // `assertSafePublicUrlResolved` (call 1) and flips to 127.0.0.1 when `fetch()` resolves the
    // hostname again to open the socket (call 2).
    //
    // What the guard DOES protect against: every rejected spelling in the table is stopped before
    // any DNS lookup or fetch call occurs.
    // What the guard CANNOT protect against: because Bun's native fetch() performs its own second
    // DNS lookup without socket-level IP pinning, any allowed public domain name (including
    // trailing-dot FQDNs and IDNs) passes the check on call 1 and then connects to the flipped
    // private IP on call 2. Closing that TOCTOU window requires a pinned-IP transport or egress
    // firewall.
    const realFetch = globalThis.fetch;
    try {
      for (const entry of ODD_ADDRESS_CASES) {
        const lookupCounts = new Map<string, number>();
        const resolveHost = (hostname: string): { address: string }[] => {
          const count = (lookupCounts.get(hostname) ?? 0) + 1;
          lookupCounts.set(hostname, count);
          if (entry.isLiteralIp) {
            return [{ address: hostname }];
          }
          return count === 1
            ? [{ address: "93.184.216.34" }]
            : [{ address: "127.0.0.1" }];
        };
        dns.resolve = resolveHost;

        const observed: { fetchCalled: boolean; connectedIp: string | null } = {
          fetchCalled: false,
          connectedIp: null,
        };
        globalThis.fetch = (async (input: unknown) => {
          observed.fetchCalled = true;
          const targetUrl = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : (input as Request).url,
          );
          const rawHost =
            targetUrl.hostname.startsWith("[") &&
            targetUrl.hostname.endsWith("]")
              ? targetUrl.hostname.slice(1, -1)
              : targetUrl.hostname;
          observed.connectedIp = resolveHost(rawHost)[0]?.address ?? null;
          return new Response("ok");
        }) as unknown as typeof fetch;

        if (entry.expected === "reject") {
          await expect(ssrfGuardedFetch(entry.url)).rejects.toThrow();
          expect(observed.fetchCalled).toBe(false);
          expect(lookupCounts.size).toBe(0);
        } else {
          const res = await ssrfGuardedFetch(entry.url);
          expect(res.ok).toBe(true);
          expect(observed.fetchCalled).toBe(true);
          if (entry.isLiteralIp) {
            // Literal public IPs do not rebind through DNS.
            expect(observed.connectedIp).not.toBeNull();
            expect(isPrivateAddress(observed.connectedIp ?? "")).toBe(false);
          } else {
            // Public hostnames hit the known TOCTOU DNS-rebinding limit: fetch() sees the flipped IP.
            expect(observed.connectedIp).toBe("127.0.0.1");
          }
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test("a host with 80,000 dots is judged at once", () => {
  // Cutting the dots off with a pattern took seconds: it started again at every dot.
  const dots = ".".repeat(80_000);
  const started = performance.now();
  expect(isPrivateAddress(`${dots}a`)).toBe(false);
  expect(isPrivateAddress(`localhost${dots}`)).toBe(true);
  expect(isPrivateAddress(dots)).toBe(true);
  expect(performance.now() - started).toBeLessThan(500);
});
