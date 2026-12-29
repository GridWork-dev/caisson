// @caisson-sh/demo-registry — public surface. Private/unpublished: apps/site's `/ui` gallery reads
// it.
export {
  licenseTierSchema,
  catalogEntryMetaSchema,
  LICENSE_TIERS,
} from "./schema.ts";
export type { LicenseTier, CatalogEntryMeta, CatalogEntry } from "./schema.ts";
export { CATALOG_ENTRIES, entriesByTier, listPackages } from "./registry.ts";
