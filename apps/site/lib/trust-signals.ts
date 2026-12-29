import { BASE_PACKAGES } from "@/lib/base-substrate";
import { source } from "@/lib/source";
import type { IconName } from "@caisson-sh/ui/components";

// Two computed facts shown on the gallery surfaces (the module-family popout and the marketplace
// page). Every number comes from the same data the rest of the site renders, never typed by hand.

export interface TruthfulSignal {
  readonly key: "open-base" | "docs-depth";
  readonly label: string;
  readonly icon: IconName;
  readonly href: string;
}

/** Server only: reads the Fumadocs source tree. Compute it in a server component and pass the
 *  result down as a prop. Importing this file from a "use client" module would pull the docs
 *  content into the browser bundle. */
export function truthfulSignals(): readonly TruthfulSignal[] {
  return [
    {
      key: "open-base",
      label: `Apache-2.0 base, ${BASE_PACKAGES.length} packages`,
      icon: "scale",
      href: "/docs/base",
    },
    {
      key: "docs-depth",
      label: `${source.getPages().length} pages of documentation`,
      icon: "book",
      href: "/docs",
    },
  ] as const;
}
