import { test, expect, describe } from "bun:test";

import robots from "./robots";
import sitemap from "./sitemap";
import { SITE_URL } from "@/lib/metadata";

describe("robots.txt", () => {
  test("a build without SITE_URL asks every crawler to stay away", () => {
    expect(process.env.SITE_URL).toBeUndefined();
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
});

describe("sitemap.xml", () => {
  const entries = sitemap();

  test("every URL is absolute on SITE_URL", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(
        entry.url.startsWith(`${SITE_URL}/`) || entry.url === SITE_URL,
      ).toBeTrue();
    }
  });

  test("no URL appears twice", () => {
    const urls = entries.map((e) => e.url);
    expect(new Set(urls).size).toBe(urls.length);
  });

  test("never lists the demo embeds or the search index", () => {
    for (const entry of entries) {
      const path = entry.url.slice(SITE_URL.length);
      expect(
        path.startsWith("/demos/") || path.startsWith("/api/"),
      ).toBeFalse();
    }
  });

  test("lists /demo, which has no internal links to be found by", () => {
    expect(entries.map((e) => e.url)).toContain(`${SITE_URL}/demo`);
  });
});
