# @caisson-sh/ds-manifest

A description of every component in [ui](../ui/README.md) as data, with two checks: does code use the components correctly, and is text readable on its background. For people who build tools or coding agents around `@caisson-sh/ui`.

## Install

```sh
npm install @caisson-sh/ds-manifest
```

Runs on a server or your own machine (Node or Bun), not in a browser.

## Example

```ts
import {
  checkUsage,
  loadBaseManifest,
  renderedContrastRatio,
} from "@caisson-sh/ds-manifest";

const manifest = loadBaseManifest();
const button = manifest.components.find(
  (component) => component.name === "Button",
);
console.log("Button variants:", button?.variants.variant?.join(", "));

// Two mistakes: a component that does not exist, and a fixed color.
const contents = `import { Button, Buton } from "@caisson-sh/ui/components";
export const Save = () => <Button style={{ color: "#777" }}>Save</Button>;`;

const findings = checkUsage(manifest, {
  files: [{ path: "save.tsx", contents }],
});
for (const { severity, file, loc, rule } of findings) {
  console.log(`${severity} ${file}:${loc?.line} ${rule}`);
}

console.log(
  "gray on white:",
  renderedContrastRatio("#777777", "#ffffff").toFixed(2),
);
```

Prints:

```text
Button variants: ghost, primary
error save.tsx:1 unknown-component
warning save.tsx:2 raw-color-literal
gray on white: 4.48
```

Normal text needs a contrast of at least 4.5 under WCAG AA (the common web accessibility standard), so this gray just fails.

If you only want to look something up, [cli](../cli/README.md) prints the same data: `caisson describe button --json`.

## What it gives you

- `loadBaseManifest`: the data for `@caisson-sh/ui` 0.7.0. Each component has its props, allowed variant values, CSS variables and accessibility notes.
- `checkUsage`: reads source text and returns findings with a rule, a file and mostly a line. It looks for unknown components, fixed colors, overridden CSS variables, wrong `data-*` values, `aria-invalid` without `aria-describedby`, and another version of `@caisson-sh/ui` in `package.json`.
- `checkContrast`: tests a color theme and returns the pairs of text and background that are below 4.5.
- `renderedContrastRatio`: the contrast of two CSS colors. Browsers have two ways to show a color the screen cannot, and you get the lower result.
- `parseComponentManifest`, `componentManifestSchema`: check a component description you made yourself. A missing or unknown field throws.

## What it does not do

- It has no components. They are in `@caisson-sh/ui`.
- `checkUsage` searches text. It does not understand your code. It does not check props, so `<Button variant="huge">` gives no finding.
- An empty result does not mean the code works. For example, `import { Button } from "@caisson-sh/ui"` passes, but the components are in `@caisson-sh/ui/components`.
- Some findings are wrong.A `data-type` or `data-size` of your own is compared with the values of the kit. A version range that allows 0.6.8 still gives a warning.
- Only hex and `oklch()` colors are found. `rgb()`, `hsl()` and names like `red` are not.
- A theme with a missing, unreadable or see-through color gives a contrast error in `checkUsage`.
- `checkContrast` tests a fixed set of pairs. Borders, focus rings and hover colors are not in it, and it does not look at your pages. It does not make a site accessible.
- One `checkUsage` call takes at most 500 files of up to 200,000 characters each. More throws.
- It does not read your files or change them. You pass in the text.

## Where it runs

- `@caisson-sh/ds-manifest`: Node and Bun. It does not work in a browser bundle, because it reads its data from a file.
- It needs no network, database or account, and does not need `@caisson-sh/ui` installed.

## Status

Version 0.4.0, not released yet. npm has 0.3.5, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
