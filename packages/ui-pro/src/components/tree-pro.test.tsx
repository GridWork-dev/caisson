import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { TreePro } from "./tree-pro";
import type { TreeNode } from "../lib/tree";

interface N {
  label: string;
}

const nodes: TreeNode<N>[] = [
  {
    id: "root",
    data: { label: "Root" },
    children: [{ id: "child", data: { label: "Child" } }],
  },
];

describe("TreePro (initial render)", () => {
  test("is a labelled tree of treeitems with level + expanded state", () => {
    const html = renderToStaticMarkup(
      <TreePro
        nodes={nodes}
        ariaLabel="Org tree"
        renderLabel={(n) => n.data.label}
        defaultExpanded={["root"]}
      />,
    );
    expect(html).toContain('role="tree"');
    expect(html).toContain('aria-label="Org tree"');
    expect(html).toContain('role="treeitem"');
    expect(html).toContain('aria-level="1"');
    expect(html).toContain('aria-level="2"'); // the revealed child
    expect(html).toContain('aria-posinset="1" aria-setsize="1"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Root");
    expect(html).toContain("Child");
  });

  test("collapsed root hides its children and shows a collapsed twisty", () => {
    const html = renderToStaticMarkup(
      <TreePro
        nodes={nodes}
        ariaLabel="Org tree"
        renderLabel={(n) => n.data.label}
      />,
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Child");
  });
});

test("virtual navigation finds the parent and retains one reachable row after scrolling", () => {
  const roots = Array.from({ length: 30 }, (_, i) => ({
    id: `root-${i}`,
    data: String(i),
    children:
      i === 0
        ? [
            { id: "first-child", data: "First" },
            { id: "last-child", data: "Last" },
          ]
        : [],
  }));
  const { container, document, dom, act, unmount } = renderIntoJsdom(
    <TreePro
      nodes={roots}
      ariaLabel="Tree"
      renderLabel={(node) => node.data}
      defaultExpanded={["root-0"]}
      rowHeight={24}
      viewportHeight={72}
    />,
  );
  try {
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    const row = (id: string) =>
      tree.querySelector<HTMLElement>(`[data-treeid="${id}"]`)!;
    const key = (value: string) =>
      act(() =>
        document.activeElement?.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: value,
            bubbles: true,
          }),
        ),
      );
    act(() => row("last-child").focus());
    key("ArrowLeft");
    expect(document.activeElement).toBe(row("root-0"));
    key("End");
    expect(document.activeElement).toBe(row("root-29"));
    expect(row("root-29").getAttribute("aria-posinset")).toBe("30");
    expect(row("root-29").getAttribute("aria-setsize")).toBe("30");
    act(() => {
      tree.scrollTop = 0;
      tree.dispatchEvent(new dom.window.Event("scroll"));
    });
    expect(
      tree.querySelectorAll('[role="treeitem"][tabindex="0"]'),
    ).toHaveLength(1);
    expect(document.activeElement).toBe(row("root-29"));
    key("Home");
    expect(document.activeElement).toBe(row("root-0"));
  } finally {
    unmount();
  }
});
