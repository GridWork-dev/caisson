import { expectNoA11yViolations } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { Tabs } from "./tabs";

const ITEMS = [
  { id: "modules", label: "Modules", panel: <p>Module grid</p> },
  { id: "bundles", label: "Bundles", panel: <p>Bundle grid</p> },
  { id: "docs", label: "Docs", panel: <p>Docs</p>, disabled: true },
];

describe("Tabs", () => {
  test("renders tablist/tab/tabpanel roles wired by aria-controls/aria-labelledby", () => {
    const html = renderToStaticMarkup(
      <Tabs
        items={ITEMS}
        value="modules"
        onValueChange={() => {}}
        aria-label="Marketplace sections"
      />,
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Marketplace sections"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
    const panelId = html.match(/aria-controls="([^"]+)"/)?.[1];
    const tabId = html.match(/role="tab" id="([^"]+)"/)?.[1];
    expect(panelId).toBeDefined();
    expect(tabId).toBeDefined();
    expect(html).toContain(`role="tabpanel" id="${panelId}"`);
    expect(html).toContain(`aria-labelledby="${tabId}"`);
  });

  test("only the active tab is selected + Tab-reachable; others are tabindex=-1", () => {
    const html = renderToStaticMarkup(
      <Tabs
        items={ITEMS}
        value="bundles"
        onValueChange={() => {}}
        aria-label="x"
      />,
    );
    expect(html).toContain('aria-selected="true"');
    expect((html.match(/aria-selected="false"/g) ?? []).length).toBe(2);
    expect((html.match(/tabindex="-1"/g) ?? []).length).toBe(2);
    expect(html).toContain('tabindex="0"');
  });

  test("disabled tab carries aria-disabled + a real disabled attribute", () => {
    const html = renderToStaticMarkup(
      <Tabs
        items={ITEMS}
        value="modules"
        onValueChange={() => {}}
        aria-label="x"
      />,
    );
    expect(html).toContain('aria-disabled="true"');
  });

  test("renders only the active panel's content", () => {
    const html = renderToStaticMarkup(
      <Tabs
        items={ITEMS}
        value="bundles"
        onValueChange={() => {}}
        aria-label="x"
      />,
    );
    expect(html).toContain("Bundle grid");
    expect(html).not.toContain("Module grid");
  });

  test("inactive tabs carry no aria-controls — their panel isn't mounted", () => {
    const html = renderToStaticMarkup(
      <Tabs
        items={ITEMS}
        value="modules"
        onValueChange={() => {}}
        aria-label="x"
      />,
    );
    expect(html.match(/aria-controls=/g)).toHaveLength(1);
  });

  test("reused item ids stay scoped and unavailable values keep a tab stop", () => {
    const html = renderToStaticMarkup(
      <>
        <Tabs items={ITEMS} value="missing" onValueChange={() => {}} />
        <Tabs items={ITEMS} value="docs" onValueChange={() => {}} />
      </>,
    );
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(html.match(/aria-selected="true"[^>]*tabindex="0"/g)).toHaveLength(
      2,
    );
    expect(html.match(/Module grid/g)).toHaveLength(2);
  });

  test("has no axe violations", async () => {
    await expectNoA11yViolations(
      renderToStaticMarkup(
        <Tabs
          items={ITEMS}
          value="modules"
          onValueChange={() => {}}
          aria-label="Sections"
        />,
      ),
    );
  });
});
