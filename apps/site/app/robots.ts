import type { MetadataRoute } from "next";

import { IS_DEPLOYED, SITE_URL } from "@/lib/metadata";

export const dynamic = "force-static";

// Paths a crawler should never spend budget on: the framed demo embeds (they render inside module
// pages, never as standalone documents) and the prebuilt search index.
const NO_CRAWL = ["/demos/", "/api/"];

export default function robots(): MetadataRoute.Robots {
  if (!IS_DEPLOYED) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: { userAgent: "*", allow: "/", disallow: NO_CRAWL },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
