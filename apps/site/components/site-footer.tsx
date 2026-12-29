import Link from "next/link";

import { Wordmark } from "@caisson-sh/brand";

import { footerRoutes, type FooterCol } from "@/lib/routes";

// The footer derives from the route registry's `footer` flag so it can't drift from the sitemap.
// Each column is the registry routes plus a few extras (docs sub-pages, llms.txt, GitHub).

// Footer links sit below the fold and see little traffic, so they skip the prefetch Next.js does
// by default when a link enters the viewport.
const FOOTER_PREFETCH = false;

const EXTRAS: Record<FooterCol, { href: string; label: string }[]> = {
  editions: [],
  product: [
    { href: "/docs", label: "Documentation" },
    { href: "/docs/getting-started", label: "Getting started" },
  ],
  resources: [
    { href: "/llms.txt", label: "llms.txt" },
    {
      href: "https://github.com/GridWork-dev/caisson",
      label: "Source on GitHub",
    },
  ],
};

const HEADINGS: Record<FooterCol, string> = {
  editions: "Module families",
  product: "Marketplace",
  resources: "Resources",
};

const COLS = (["editions", "product", "resources"] as const).map((col) => ({
  heading: HEADINGS[col],
  links: [
    // Prefer the terse navLabel when a route has one — the footer showed "Local-first AI"
    // while the nav showed "Local-first". Same rule as
    // site-nav.tsx, so the footer can never drift from the nav again; the one other route
    // with a navLabel, /ui, deliberately reads "UI Pro" (its product name) here too.
    ...footerRoutes(col).map((r) => ({
      href: r.path,
      label: r.navLabel ?? r.label,
    })),
    ...EXTRAS[col],
  ],
}));

export function SiteFooter() {
  return (
    <footer className="cs-footer">
      <div className="cs-container cs-footer-cols">
        <div>
          <Wordmark descriptor />
          <p className="cs-footnote" style={{ marginTop: "var(--cs-space-3)" }}>
            Compliance-grade infrastructure for regulated SaaS.
          </p>
          <p className="cs-footnote" style={{ marginTop: "var(--cs-space-4)" }}>
            © {new Date().getFullYear()} GridWork
          </p>
          <p className="cs-footnote" style={{ marginTop: "var(--cs-space-2)" }}>
            Every package is Apache-2.0.
          </p>
        </div>
        {COLS.map((col) => (
          <nav key={col.heading} aria-label={col.heading}>
            <div className="cs-footer-heading">{col.heading}</div>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {col.links.map((l) => (
                <li key={l.href} style={{ marginBottom: "var(--cs-space-2)" }}>
                  <Link href={l.href} prefetch={FOOTER_PREFETCH}>
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
    </footer>
  );
}
