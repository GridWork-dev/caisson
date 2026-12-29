import type { MetadataRoute } from "next";

// Single source of truth for the marketing routes. The sitemap and the footer columns derive from
// this one list, so a page cannot appear in one and be missing from the other; the primary nav is
// shaped by hand in site-nav.tsx over BUNDLE_ROUTES. Docs routes are not here (they come from
// Fumadocs `source.getPages()`).

export type RouteGroup = "home" | "edition" | "product";

/** Footer column a route renders in. */
export type FooterCol = "editions" | "product" | "resources";

type ChangeFrequency = NonNullable<
  MetadataRoute.Sitemap[number]["changeFrequency"]
>;

export interface MarketingRoute {
  /** Path relative to origin; `""` is the home page. */
  path: string;
  /** Canonical label — used in the footer and as the default nav label. */
  label: string;
  /** Shorter label for the space-constrained primary nav, when it differs from `label`. */
  navLabel?: string;
  /** sitemap priority. */
  priority: number;
  /** sitemap changeFrequency. */
  changeFrequency: ChangeFrequency;
  /** Grouping for sitemap ordering + the derived slices below. */
  group: RouteGroup;
  /** Footer column this route renders in; omitted = not in the footer. */
  footer?: FooterCol;
}

// Order matters: it is the order of the sitemap.
export const MARKETING_ROUTES: readonly MarketingRoute[] = [
  { path: "", label: "Home", priority: 1.0, changeFrequency: "weekly", group: "home" }, // prettier-ignore
  { path: "/compliance", label: "Compliance", priority: 0.9, changeFrequency: "weekly", group: "edition", footer: "editions" }, // prettier-ignore
  { path: "/ai-kit", label: "AI-Production", priority: 0.9, changeFrequency: "weekly", group: "edition", footer: "editions" }, // prettier-ignore
  { path: "/local-first", label: "Local-first AI", navLabel: "Local-first", priority: 0.9, changeFrequency: "weekly", group: "edition", footer: "editions" }, // prettier-ignore
  { path: "/agentic-dev", label: "Agentic-Dev", priority: 0.9, changeFrequency: "weekly", group: "edition", footer: "editions" }, // prettier-ignore
  { path: "/provenance", label: "Provenance", priority: 0.9, changeFrequency: "weekly", group: "edition", footer: "editions" }, // prettier-ignore
  { path: "/marketplace", label: "Marketplace", priority: 0.9, changeFrequency: "weekly", group: "product", footer: "product" }, // prettier-ignore
  { path: "/ui", label: "UI Pro showcase", navLabel: "UI Pro", priority: 0.7, changeFrequency: "weekly", group: "product", footer: "resources" }, // prettier-ignore
  // Not linked from the nav or the footer; listing it here puts it in the sitemap.
  { path: "/demo", label: "Try it", priority: 0.8, changeFrequency: "weekly", group: "product" }, // prettier-ignore
];

/** The bundle persona pages, in display order — single-sourced for the nav, the footer, and the
 *  sitemap. (`edition` is the older name for a module family.) */
export const BUNDLE_ROUTES = MARKETING_ROUTES.filter(
  (r) => r.group === "edition",
);

/** Routes flagged for footer column `col`, in declared order. */
export function footerRoutes(col: FooterCol): readonly MarketingRoute[] {
  return MARKETING_ROUTES.filter((r) => r.footer === col);
}
