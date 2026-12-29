# @caisson-sh/ui

41 React components for dashboards and product pages, styled with plain CSS and one set of color, text and spacing variables that you can change.

## Install

```sh
npm install @caisson-sh/ui react react-dom lucide-react
```

The components are TypeScript source files (`.tsx`) that import their own CSS, so your bundler has to compile both from `node_modules`. In Next.js, add `transpilePackages: ["@caisson-sh/ui"]` to `next.config`. Bun can load them directly, Node cannot.

Import two stylesheets once, in the root file of your app, in this order:

```js
import "@caisson-sh/ui/styles/tokens.css";
import "@caisson-sh/ui/styles/base.css";
```

- `tokens.css` holds the `--cs-*` variables for dark and light. Every component needs it.
- `base.css` is a page reset with shared layout and text classes. `Section`, `Hero` and `FeatureGrid` need it. It also restyles `body` and all links on the page.

You do not need Tailwind. You do not need a font: none is included, and text falls back to the system font unless you load Hubot Sans and Martian Mono. To use other fonts, set `--font-sans` and `--font-mono` on the `html` element.

If TypeScript does not accept the `.css` imports, add a file `css.d.ts` with `declare module "*.css";`.

## Example

```tsx
import {
  Badge,
  Button,
  Card,
  DataTable,
  MoneyCell,
} from "@caisson-sh/ui/components";

const invoices = [
  { id: "INV-001", cents: 125000, paid: true },
  { id: "INV-002", cents: 4900, paid: false },
];

export function Invoices() {
  return (
    <Card>
      <DataTable
        rows={invoices}
        rowKey={(row) => row.id}
        columns={[
          { key: "id", header: "Invoice", render: (row) => row.id },
          {
            key: "total",
            header: "Total",
            numeric: true,
            render: (row) => <MoneyCell value={row.cents} />,
          },
          {
            key: "status",
            header: "Status",
            render: (row) => (
              <Badge tone={row.paid ? "success" : "warning"}>
                {row.paid ? "Paid" : "Open"}
              </Badge>
            ),
          },
        ]}
      />
      <Button asChild>
        <a href="/invoices/new">New invoice</a>
      </Button>
    </Card>
  );
}
```

Change the colors. This part is plain JavaScript and also runs on a server:

```ts
import { createTheme, themeToCssText } from "@caisson-sh/ui/theme";

const theme = createTheme({
  preset: "pressure",
  overrides: { light: { accent: "oklch(0.45 0.16 300)" } },
});

// Put this text in a <style> tag after tokens.css.
const css = themeToCssText(theme);
for (const line of css.split("\n")) {
  if (line.includes("--cs-accent:")) console.log(line.trim());
}
```

Prints:

```text
--cs-accent: oklch(0.70 0.13 150);
--cs-accent: oklch(0.45 0.16 300);
--cs-accent: oklch(0.45 0.16 300);
```

The first line is for dark mode, the second for visitors whose system is set to light, the third for `<html data-theme="light">`.

## What it gives you

All 41 components, by use:

- `Section`, `Hero`, `Card`, `FeatureGrid`, `Faq`, `Accordion`, `Reveal`: page sections, cards, lists that open and close, and a fade-in on scroll.
- `AppShell`, `Tabs`, `Pagination`, `ThemeToggle`: a dashboard frame with sidebar and top bar, tabs, page buttons and a dark/light button.
- `Button`, `FormField`, `Select`, `Checkbox`, `Radio`, `Switch`, `CopyField`: form controls. `FormField` connects a label, help text and error to its input.
- `Dialog`, `ConfirmDialog`, `Toast`, `ToastRegion`: windows built on the browser's own `<dialog>`, and short messages.
- `DataTable`, `DetailList`, `MetricStat`, `MoneyCell`, `LedgerList`, `LedgerRow`: tables, key and value lists, single figures and amounts.
- `LoadingState`, `EmptyState`, `ErrorState`: what to show while data loads, is missing or failed.
- `Badge`, `StatusChip`, `StatusPill`, `Icon`: labels and icons.
- `CodeBlock`, `Terminal`: framed code. They do not color the code for you.
- `BundleCard`, `SkuMatrix`, `MobileBuyBar`, `CredentialStrip`: a linked product card, a comparison table, a price bar for phones and a row of names.
- `createTheme`, `themeToCssText`, `applyTheme`, `registerPreset`: three built-in color sets (`caisson`, `pressure`, `bulkhead`) and your own.

## What it does not do

- It does not keep state for you. `Dialog`, `Tabs`, `Switch` and the sort, filter and page of `DataTable` are props that you set. `Toast` has no timer and no queue.
- `DataTable` works on the rows you pass in and puts every row of the page in the document. For grouping, CSV export and long lists see [ui-pro](../ui-pro/README.md), which also has menus, tooltips and a date range picker.
- `ThemeToggle` saves the choice in `localStorage`, but it does not apply it on the next visit. Put `themeInitScript` in an inline script in the page head for that. `Reveal` needs the same script to animate.
- `createTheme` changes 15 color values. For status colors, fonts and spacing, set the CSS variables yourself. It does not check that your colors are readable.
- `Icon` knows 32 names. Any other name renders nothing, and TypeScript does not warn you. You can add drawings with `registerIcons`, but TypeScript accepts only 37 fixed names there, such as `worm`. A name of your own needs a cast.
- For a secret, give `CopyField` `secret` and `getValue`, a function that fetches it when the user clicks Copy. The page itself never holds the value. A secret passed as `value` throws.
- It is not translated. Texts such as "Prev", "Next" and "Copy" are fixed in English. `MoneyCell` formats whole US cents or whole credits and throws on a fraction. `LedgerList` shows times in the time zone of the machine that renders it.
- It does not promise to meet an accessibility standard. Test your own pages.
- `Switch`, `Pagination` and `DataTable` can render in a Server Component. Pass their callbacks from a Client Component.

## Where it runs

- `@caisson-sh/ui`, `@caisson-sh/ui/tokens`, `@caisson-sh/ui/theme`: Node, Bun and browsers. `applyTheme` needs a page and does nothing on a server.
- `@caisson-sh/ui/components`: browsers and server rendering with React 19, through a bundler, or Bun.
- Client-side React: `AppShell`, `ConfirmDialog`, `CopyField`, `Dialog`, `Reveal`, `Tabs` and `ThemeToggle` are marked `"use client"`. With React Server Components, also use `Switch`, `Pagination`, and a `DataTable` that sorts, filters or has several pages, only from your own `"use client"` file. They attach event handlers but are not marked. The other components can render on the server.
- Browsers need support for `oklch()` colors.
- Peer dependencies: `react` and `react-dom` 19, `lucide-react` 1.21 or newer. It also installs `radix-ui` and `zod`.

## Status

Version 0.7.0, not released yet. npm has 0.6.8, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
