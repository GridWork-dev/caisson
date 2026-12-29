// JSON-LD structured data. A single root @graph with a stable @id (the WebSite) lives in the root
// layout; page-scoped nodes (SoftwareApplication / BreadcrumbList / FAQPage) are added per page.
// Serialization escapes `<` so a stray "</script>" in any field cannot break out of the <script>
// tag. There is deliberately no Organization node: a copy of this site must not claim to be the
// company behind the packages.
import { SITE_NAME, SITE_URL } from "./metadata";

export const SITE_ID = `${SITE_URL}/#website`;

/** XSS-safe serialize for a dangerouslySetInnerHTML JSON-LD payload. */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

/** Root @graph, rendered once in the root layout. */
export const rootGraph = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": SITE_ID,
      name: SITE_NAME,
      url: SITE_URL,
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: `${SITE_URL}/docs?q={search_term_string}`,
        },
        "query-input": "required name=search_term_string",
      },
    },
  ],
};

/** A page-scoped SoftwareApplication node. The Offer is price 0: the code is Apache-2.0 and free
 *  (Google's software rich result wants an Offer, and a zero price states the truth). */
export function softwareApplication(opts: {
  name: string;
  description: string;
  url: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: opts.name,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Any",
    description: opts.description,
    url: opts.url,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  };
}

/**
 * A per-module SoftwareApplication node. Emitted on the module's own depth page and reused, one per
 * element, by `moduleItemList` on the gallery so both surfaces describe the identical entity/URL.
 */
export function moduleSoftwareApplication(
  m: { id: string; label: string; blurb: string },
  opts: { description?: string } = {},
) {
  return softwareApplication({
    name: m.label,
    description: opts.description ?? m.blurb,
    url: `${SITE_URL}/marketplace/modules/${m.id}`,
  });
}

/**
 * ItemList of the modules for the marketplace gallery. Each element is the module's own
 * SoftwareApplication node, `url` pointing at its depth page.
 */
export function moduleItemList(
  modules: readonly { id: string; label: string; blurb: string }[],
) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "Caisson modules",
    numberOfItems: modules.length,
    itemListElement: modules.map((m, i) => {
      const { "@context": _ctx, ...item } = moduleSoftwareApplication(m);
      return {
        "@type": "ListItem",
        position: i + 1,
        item,
      };
    }),
  };
}

/** BreadcrumbList for hub/spoke crawl paths. */
export function breadcrumb(items: readonly { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: it.name,
      item: `${SITE_URL}${it.path}`,
    })),
  };
}

/**
 * FAQPage — kept for AI retrieval where a REAL FAQ exists (Google sunset the rich result May 2026).
 * Only emit when the questions render visibly on the page.
 */
export function faqPage(
  items: readonly { question: string; answer: string }[],
) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((it) => ({
      "@type": "Question",
      name: it.question,
      acceptedAnswer: { "@type": "Answer", text: it.answer },
    })),
  };
}
