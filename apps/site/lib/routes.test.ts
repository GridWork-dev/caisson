import { test, expect, describe } from "bun:test";

import { MARKETING_ROUTES, BUNDLE_ROUTES, footerRoutes } from "./routes";

// The marketing route registry is the single source of truth that sitemap.ts and site-footer
// derive from. These invariants guard that derivation against drift — a
// regression here is a silently-wrong sitemap or a missing footer link.

describe("MARKETING_ROUTES registry", () => {
  test("paths are unique", () => {
    const paths = MARKETING_ROUTES.map((r) => r.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("home is the empty path with top priority", () => {
    const home = MARKETING_ROUTES.find((r) => r.group === "home");
    expect(home).toBeDefined();
    expect(home?.path).toBe("");
    expect(home?.priority).toBe(1.0);
  });

  test("every non-home path is absolute (leading slash) and slug-shaped", () => {
    for (const r of MARKETING_ROUTES) {
      if (r.group === "home") continue;
      expect(r.path.startsWith("/")).toBe(true);
      expect(r.path).not.toMatch(/\s/);
    }
  });

  test("priorities are within the sitemap range and preserved per group", () => {
    for (const r of MARKETING_ROUTES) {
      expect(r.priority).toBeGreaterThan(0);
      expect(r.priority).toBeLessThanOrEqual(1.0);
    }
    const byPath = (p: string) => MARKETING_ROUTES.find((r) => r.path === p);
    expect(byPath("/marketplace")?.priority).toBe(0.9);
  });

  test("every route declares a changeFrequency", () => {
    for (const r of MARKETING_ROUTES) {
      expect(typeof r.changeFrequency).toBe("string");
      expect(r.changeFrequency.length).toBeGreaterThan(0);
    }
  });
});

describe("derived route slices", () => {
  test("BUNDLE_ROUTES is exactly the five bundle persona pages in display order", () => {
    expect(BUNDLE_ROUTES.map((r) => r.path)).toEqual([
      "/compliance",
      "/ai-kit",
      "/local-first",
      "/agentic-dev",
      "/provenance",
    ]);
  });

  test("/ui is in the registry (sitemap + footer)", () => {
    const ui = MARKETING_ROUTES.find((r) => r.path === "/ui");
    expect(ui).toBeDefined();
    expect(ui?.footer).toBe("resources");
  });

  test("every footer column is filled from the registry", () => {
    expect(footerRoutes("editions").map((r) => r.path)).toEqual(
      BUNDLE_ROUTES.map((r) => r.path),
    );
    expect(footerRoutes("product").map((r) => r.path)).toEqual([
      "/marketplace",
    ]);
    expect(footerRoutes("resources").map((r) => r.path)).toEqual(["/ui"]);
  });

  test("local-first carries a short navLabel distinct from its full label", () => {
    const lf = MARKETING_ROUTES.find((r) => r.path === "/local-first");
    expect(lf?.label).toBe("Local-first AI");
    expect(lf?.navLabel).toBe("Local-first");
  });

  test("derived slices are all subsets of the registry", () => {
    const all = new Set(MARKETING_ROUTES);
    for (const r of BUNDLE_ROUTES) expect(all.has(r)).toBe(true);
  });
});
