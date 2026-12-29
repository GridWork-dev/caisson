import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AreaChart, BarChart, LineChart, Sparkline } from "./charts";

describe("Charts", () => {
  test("LineChart renders an accessible svg with a titled path", () => {
    const html = renderToStaticMarkup(
      <LineChart
        data={[4, 9, 2, 7]}
        title="Weekly signups"
        description="last 4 weeks"
      />,
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Weekly signups"');
    expect(html).toContain("<title>Weekly signups</title>");
    expect(html).toContain("<desc>last 4 weeks</desc>");
    expect(html).toContain("cs-chart__line");
    expect(html).toContain("<path");
  });

  test("AreaChart draws a filled area plus the line", () => {
    const html = renderToStaticMarkup(
      <AreaChart data={[1, 3, 2]} title="Usage" />,
    );
    expect(html).toContain("cs-chart__area");
    expect(html).toContain("cs-chart__line");
  });

  test("BarChart renders one bar per datum with axis ticks", () => {
    const html = renderToStaticMarkup(
      <BarChart
        data={[10, 20, 30]}
        labels={["a", "b", "c"]}
        title="By region"
      />,
    );
    expect(html).toContain("cs-chart__bar");
    expect(html).toContain("cs-chart__tick");
  });

  test("Sparkline renders a compact titled line, no axes", () => {
    const html = renderToStaticMarkup(
      <Sparkline data={[1, 2, 1, 3, 2]} title="Trend" />,
    );
    expect(html).toContain("cs-sparkline");
    expect(html).toContain("<title>Trend</title>");
    expect(html).not.toContain("cs-chart__tick");
  });
});

test("all-negative bar and area charts keep the zero baseline in the plot", () => {
  const bar = renderToStaticMarkup(
    <BarChart data={[-100, -60]} title="Delta" width={200} height={100} />,
  );
  const area = renderToStaticMarkup(
    <AreaChart data={[-100, -60]} title="Delta" width={200} height={100} />,
  );
  expect(bar).toMatch(/<rect[^>]* y="8"/);
  expect(area).toMatch(/<path[^>]* d="[^"]*L40 8 Z"/);
});

test("shows compact labels and preserves exact large tick values in tooltips", () => {
  const html = renderToStaticMarkup(
    <LineChart data={[12_000_000, 48_000_000]} title="Tokens" />,
  );
  expect(html).toContain("<title>20000000</title>20M</text>");
  expect(html).toContain("<title>40000000</title>40M</text>");
});

test("negative five-digit axis labels fit using compact notation with exact titles", () => {
  const html = renderToStaticMarkup(
    <LineChart data={[-99_999, -50_000]} title="Outflow" />,
  );
  expect(html).toContain("<title>-80000</title>-80K</text>");
});
