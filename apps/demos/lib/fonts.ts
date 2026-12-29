// Brand fonts, self-hosted from the @fontsource-variable npm packages (both SIL OFL 1.1). The build
// needs no font service and the page loads nothing from another origin, so the CSP font-src stays
// 'self'. The demos load the same two faces as apps/site, so an embed does not look like a
// foreign panel inside the page that frames it.
import "@fontsource-variable/hubot-sans/wdth.css";
import "@fontsource-variable/martian-mono/index.css";

import type { CSSProperties } from "react";

/** Set on <html>: the two variables the @caisson-sh/ui token stacks read (`var(--font-sans, …)`
 *  in packages/ui). Both are variable fonts, so every weight is available. */
export const fontStyle = {
  "--font-sans": '"Hubot Sans Variable", system-ui, sans-serif',
  "--font-mono": '"Martian Mono Variable", ui-monospace, monospace',
} as CSSProperties;
