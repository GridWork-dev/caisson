import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { DataTablePro, type DataTableProColumn } from "./data-table-pro";

interface Row {
  team: string;
  seats: number;
}

const columns: readonly DataTableProColumn<Row>[] = [
  {
    key: "team",
    header: "Team",
    render: (r) => r.team,
    value: (r) => r.team,
    sortable: true,
    filterable: true,
    groupable: true,
    exportHeader: "Team",
  },
  {
    key: "seats",
    header: "Seats",
    render: (r) => r.seats,
    numeric: true,
    value: (r) => r.seats,
    sortable: true,
    aggregate: "sum",
    exportHeader: "Seats",
  },
];

const rows: Row[] = [
  { team: "Acme", seats: 12 },
  { team: "Beta", seats: 3 },
];

describe("DataTablePro (initial render)", () => {
  test("renders a sortable, filterable grid with all rows and a status line", () => {
    const html = renderToStaticMarkup(
      <DataTablePro
        columns={columns}
        rows={rows}
        rowKey={(r) => r.team}
        exportFileName="teams.csv"
      />,
    );
    // headers + sort affordance
    expect(html).toContain("Team");
    expect(html).toContain("Seats");
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain("cs-grid__sort");
    // filter builder present (labelled controls)
    expect(html).toContain('aria-label="Filter column"');
    expect(html).toContain('aria-label="Filter operator"');
    expect(html).toContain('aria-label="Filter value"');
    // group + columns + export controls
    expect(html).toContain('aria-label="Group by column"');
    expect(html).toContain("Columns");
    expect(html).toContain("Export CSV");
    // rows render
    expect(html).toContain("Acme");
    expect(html).toContain("Beta");
    // status reflects total
    expect(html).toContain('role="status"');
    expect(html).toContain("2 of 2 rows");
  });

  test("no export button unless exportFileName is set", () => {
    const html = renderToStaticMarkup(
      <DataTablePro columns={columns} rows={rows} rowKey={(r) => r.team} />,
    );
    expect(html).not.toContain("Export CSV");
  });

  test("virtualized mode caps the scroll viewport", () => {
    const html = renderToStaticMarkup(
      <DataTablePro
        columns={columns}
        rows={rows}
        rowKey={(r) => r.team}
        rowHeight={40}
        viewportHeight={200}
      />,
    );
    expect(html).toContain("max-height:200px");
  });
});

test("names virtual scroll and reports logical row positions to assistive technology", () => {
  const rows = Array.from({ length: 30 }, (_, score) => ({ score }));
  const html = renderToStaticMarkup(
    <DataTablePro
      rows={rows}
      columns={[
        {
          key: "score",
          header: "Score",
          render: (row) => row.score,
        },
      ]}
      rowKey={(row) => String(row.score)}
      rowHeight={30}
      viewportHeight={90}
    />,
  );
  expect(html).toContain(
    'role="region" aria-label="Scroll table rows" tabindex="0"',
  );
  expect(html).toContain('aria-rowcount="31"');
  expect(html).toContain('aria-rowindex="1"');
  expect(html).toContain('aria-rowindex="2"');
});

test("does not use the base package's layout grid class", () => {
  const html = renderToStaticMarkup(
    <DataTablePro rows={[]} columns={[]} rowKey={() => ""} />,
  );
  expect(html).toContain('class="cs-data-grid"');
  expect(html).not.toContain('class="cs-grid"');
});

test("virtual scrolling resets when applying and clearing filters", () => {
  const allRows = Array.from({ length: 200 }, (_, i) => ({
    team: `Team ${i}`,
    seats: i,
  }));
  const { container, dom, act, unmount } = renderIntoJsdom(
    <DataTablePro
      rows={allRows}
      columns={columns}
      rowKey={(row) => row.team}
      rowHeight={32}
      views={[
        {
          name: "First five",
          filters: [{ columnKey: "seats", op: "lt", value: "5" }],
          sort: null,
          groupBy: null,
        },
        { name: "All", filters: [], sort: null, groupBy: null },
      ]}
    />,
  );
  try {
    const scroller = container.querySelector<HTMLElement>(".cs-grid__scroll")!;
    const view = container.querySelector<HTMLSelectElement>(
      '[aria-label="Apply saved view"]',
    )!;
    act(() => {
      scroller.scrollTop = 5000;
      scroller.dispatchEvent(new dom.window.Event("scroll"));
    });
    for (const name of ["First five", "All"]) {
      act(() => {
        view.value = name;
        view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
      expect(scroller.scrollTop).toBe(0);
      expect(
        scroller
          .querySelector("tbody [aria-rowindex]")
          ?.getAttribute("aria-rowindex"),
      ).toBe("2");
    }
  } finally {
    unmount();
  }
});

test("pinning a second column replaces the sticky column", () => {
  const { container, act, unmount } = renderIntoJsdom(
    <DataTablePro rows={rows} columns={columns} rowKey={(row) => row.team} />,
  );
  try {
    const [team, seats] = container.querySelectorAll<HTMLInputElement>(
      ".cs-grid__pin input",
    );
    act(() => team!.click());
    act(() => seats!.click());
    const pinned = [...container.querySelectorAll("th[data-pinned]")];
    expect(pinned).toHaveLength(1);
    expect(pinned[0]?.textContent).toContain("Seats");
  } finally {
    unmount();
  }
});

test("forced colors scope the border to the Pro table", async () => {
  const css = await Bun.file(
    new URL("./data-table-pro.css", import.meta.url),
  ).text();
  expect(css).toMatch(
    /@media \(forced-colors: active\)\s*\{\s*\.cs-data-grid,/,
  );
});
