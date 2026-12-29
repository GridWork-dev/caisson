// @caisson-sh/brand — the Caisson brand layer. The wordmark + glyph lockup and the bespoke
// domain glyph set, kept out of the `@caisson-sh/ui` floor so the kit stays brand-neutral for reuse.
// The code is Apache-2.0; the name and the logo stay reserved (see NOTICE). Not on npm. Apps consume
// this package directly and register the glyphs into the kit icon surface at startup via
// `registerIcons(brandGlyphs)`.
export { Glyph, Wordmark } from "./brand.tsx";
export type { WordmarkProps } from "./brand.tsx";
export { brandGlyphs } from "./glyphs.tsx";
