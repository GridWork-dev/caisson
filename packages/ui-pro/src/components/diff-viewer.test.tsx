import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { DEFAULT_REDACT_KEYS } from "../lib/redact";
import { DiffViewer } from "./diff-viewer";

describe("DiffViewer", () => {
  test("text diff renders add/remove ops with a layout toggle", () => {
    const html = renderToStaticMarkup(
      <DiffViewer kind="text" before={"a\nb\nc"} after={"a\nB\nc"} />,
    );
    expect(html).toContain('data-op="add"');
    expect(html).toContain('data-op="remove"');
    expect(html).toContain('aria-pressed="true"'); // the active view button
  });

  test("json diff shows changed key paths", () => {
    const html = renderToStaticMarkup(
      <DiffViewer
        kind="json"
        before={{ seats: 10, region: "us" }}
        after={{ seats: 12, region: "us" }}
      />,
    );
    expect(html).toContain("$.seats");
    expect(html).toContain("12");
  });

  test("json diff masks a secret key in both panes", () => {
    const html = renderToStaticMarkup(
      <DiffViewer
        kind="json"
        before={{ token: "sk-OLD" }}
        after={{ token: "sk-NEW" }}
        redactKeys={DEFAULT_REDACT_KEYS}
      />,
    );
    expect(html).not.toContain("sk-OLD");
    expect(html).not.toContain("sk-NEW");
  });
});

test("unified diff rows expose text and JSON cell semantics with change names", () => {
  for (const fixture of [
    <DiffViewer kind="text" view="unified" before="old" after="new" />,
    <DiffViewer
      kind="json"
      view="unified"
      before={{ key: "old" }}
      after={{ key: "new" }}
    />,
  ]) {
    const { container, unmount } = renderIntoJsdom(fixture);
    try {
      const rows = [...container.querySelectorAll('[role="row"]')];
      expect(rows.length).toBeGreaterThan(0);
      expect(
        rows.every((row) => row.querySelector(':scope > [role="cell"]')),
      ).toBe(true);
      expect(container.textContent).toContain("Removed");
      expect(container.textContent).toContain("Added");
    } finally {
      unmount();
    }
  }
});

test("masked DiffViewer ignores serialization hooks in an added object", () => {
  let calls = 0;
  const after = {
    nested: {
      safe: 1,
      toJSON() {
        calls++;
        return { password: "synthetic-hook-output" };
      },
    },
  };
  const html = renderToStaticMarkup(
    <DiffViewer
      kind="json"
      before={{}}
      after={after}
      redactKeys={DEFAULT_REDACT_KEYS}
    />,
  );
  expect(calls).toBe(0);
  expect(html).not.toContain("synthetic-hook-output");
  expect(html).toContain("safe");
});
