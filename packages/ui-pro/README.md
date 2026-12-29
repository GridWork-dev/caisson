# @caisson-sh/ui-pro

17 React components for internal tools and admin pages: a large data table, a tree, an audit log view, a JSON viewer, charts, a command menu and more. It extends [ui](../ui/README.md) and uses its colors and base components.

"Pro" means the bigger, more specialized components. It is free and open source under Apache-2.0, like `ui`.

## Install

```sh
npm install @caisson-sh/ui-pro @caisson-sh/ui react react-dom lucide-react
```

The package loads CSS files and TypeScript source from `ui`, so your bundler has to compile both from `node_modules`. In Next.js, add `transpilePackages: ["@caisson-sh/ui", "@caisson-sh/ui-pro"]` to `next.config`. Bun can load it directly, Node cannot.

Import the two stylesheets of `ui` once, in the root file of your app, in this order:

```js
import "@caisson-sh/ui/styles/tokens.css";
import "@caisson-sh/ui/styles/base.css";
```

- `tokens.css` holds the `--cs-*` variables that every component reads.
- `base.css` is a page reset. It also restyles `body` and all links on the page.

Each component imports its own CSS. You do not need Tailwind or a font.

## Example

```tsx
"use client";

import { DataTablePro } from "@caisson-sh/ui-pro";

interface Order {
  id: string;
  region: string;
  total: number;
}

export function Orders({ orders }: { orders: Order[] }) {
  return (
    <DataTablePro
      rows={orders}
      rowKey={(order) => order.id}
      rowHeight={36}
      exportFileName="orders.csv"
      columns={[
        {
          key: "id",
          header: "Order",
          value: (o) => o.id,
          render: (o) => o.id,
          sortable: true,
        },
        {
          key: "region",
          header: "Region",
          value: (o) => o.region,
          render: (o) => o.region,
          groupable: true,
        },
        {
          key: "total",
          header: "Total",
          value: (o) => o.total,
          render: (o) => o.total.toFixed(2),
          numeric: true,
          sortable: true,
          aggregate: "sum",
        },
      ]}
    />
  );
}
```

A column needs `value` to be sorted, filtered, grouped or exported.

The logic behind the components is exported as plain functions. Here an audit log is checked for a missing entry:

```tsx
import { renderToStaticMarkup } from "react-dom/server";
import { AuditTimeline, verifyChain } from "@caisson-sh/ui-pro";

const entries = [
  { id: "1", timestamp: "09:00", action: "Key created", hash: "aaa" },
  {
    id: "2",
    timestamp: "09:05",
    action: "Key used",
    hash: "bbb",
    prevHash: "aaa",
  },
  {
    id: "4",
    timestamp: "09:20",
    action: "Key deleted",
    hash: "ddd",
    prevHash: "ccc",
  },
];

console.log(verifyChain(entries));

const html = renderToStaticMarkup(<AuditTimeline entries={entries} />);
console.log("page shows a broken link:", html.includes("Broken"));
```

Prints:

```text
[ "genesis", "verified", "broken" ]
page shows a broken link: true
```

## What it gives you

All 17 components:

- `DataTablePro`: a table with filters, sorting, grouping with totals, hidden and pinned columns, CSV export and saved views. With `rowHeight` it renders only the rows in view.
- `TreePro`: a tree that renders only the rows in view, works with the keyboard and can load children later.
- `OpsMatrix`: a table of yes, partly, no or a note, for example roles against permissions.
- `AuditTimeline`: a log whose entries each carry a hash (a fingerprint) of the entry before. It marks a broken link.
- `PayloadViewer`, `DiffViewer`: show JSON as a tree, and show what changed between two texts or two JSON values.
- `TypeToConfirm`: a dialog that enables its button only after the reader types a given phrase.
- `DateRangePicker`: two date fields with presets, including fiscal quarter and billing cycle, and a comparison range.
- `LineChart`, `AreaChart`, `BarChart`, `Sparkline`: small SVG charts of one series of numbers.
- `CommandPalette`, `KanbanBoard`: a searchable command menu opened with Ctrl+K or Cmd+K, and a board with cards to drag or move by button.
- `Tooltip`, `Popover`, `Menu`: small panels placed next to the element that opens them.

## What it does not do

- It loads and stores nothing. You pass the data in and save changes yourself.
- `DataTablePro` renders every row while grouping is on, even with `rowHeight`. You can pin one column: pinning another replaces it. A saved view does not hold hidden or pinned columns.
- The CSV export puts an apostrophe before every text that starts with `-`, `+`, `=` or `@`, to stop a spreadsheet from running it as a formula. Numbers stay numbers.
- `AuditTimeline` compares each `prevHash` with the hash before it. It does not recompute hashes, so it cannot see an entry that was edited but kept its old hash, missing entries at the start or the end, or a log that was rewritten as a whole. The first entry is marked "Root" only if it has no `prevHash`. Your own status per row, passed as `statuses`, can show edited entries, but not missing ones. For those, check the whole log with `verifyChainAsync` from `@caisson-sh/kernel/audit-verify` (see [kernel](../kernel/README.md)) and its anchor (the length and last hash), saved in a separate place.
- Masking is for display only: the full data still reaches the browser. To keep secrets out of the page, call `redactValue(data, DEFAULT_REDACT_KEYS)` on the server. Both come from `@caisson-sh/kernel/redact`.
- `PayloadViewer` masks values by key name, and secrets that it recognises in texts and in key names, in the tree, in Raw and in Copy. Your own keys are added to the standard ones.
- `DiffViewer` masks nothing unless you pass `redactKeys`, which works for JSON, not for text. A masked value that changed is listed as changed, without the value. For this, use `await diffJson(before, after, keys)`.
- `TypeToConfirm` slows a person down. It is not a permission check.
- `DateRangePicker` computes presets from today's date in UTC. `timeZone` is only a label. It does not stop a start date after the end date.
- `TreePro` calls `onLoadChildren` each time a row with children is opened, not only the first time. Ignore ids you already loaded.
- Charts show one series, and no values when you point at a bar or line. Point at a shortened number on the axis to see all of it. The `labels` of `BarChart` do not line up with its bars.
- Texts in the components are English, and many cannot be changed.
- For rendering on a Node server, bundle both UI packages with a bundler that reads CSS and TypeScript (in Next.js add both to `transpilePackages`), or use Bun.

## Where it runs

- `@caisson-sh/ui-pro`: browsers and server rendering, through a bundler, or Bun. Node alone cannot load the CSS files.
- `@caisson-sh/ui-pro/components`: the same exports as TypeScript source. TypeScript then asks for the setting `allowImportingTsExtensions`, so prefer the main entry.
- Client-side React: 11 components are marked `"use client"`: `DataTablePro`, `TreePro`, `PayloadViewer`, `DiffViewer`, `TypeToConfirm`, `DateRangePicker`, `CommandPalette`, `KanbanBoard`, `Tooltip`, `Popover`, `Menu`.
- `OpsMatrix`, `AuditTimeline` and the four charts have no state and also render in React Server Components.
- Peer dependencies: `react` and `react-dom` 19, `lucide-react` 1.21 or newer. It installs `@caisson-sh/ui` and `@caisson-sh/kernel`.

## Status

Version 0.4.0, not released yet. npm has 0.3.9, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
