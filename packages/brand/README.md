# @caisson-sh/brand

The Caisson wordmark, the logo and 37 icons for the documentation site. This is the only package that
is not on npm: `@caisson-sh/ui` stays free of any brand, so you can use it for your own product.

```tsx
import { registerIcons } from "@caisson-sh/ui/components";
import { brandGlyphs, Wordmark } from "@caisson-sh/brand";

// Once, when the app starts.
registerIcons(brandGlyphs);

export function Header() {
  return <Wordmark descriptor />;
}
```

The code is Apache-2.0. The name "Caisson" and the logo stay reserved, so please replace them in your own
site.
