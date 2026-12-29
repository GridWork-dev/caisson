import { describe, expect, test } from "bun:test";
import { renderIntoJsdom } from "@caisson-sh/testing";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PayloadViewer } from "./payload-viewer";

const payload = {
  event: "purchase.completed",
  amountCents: 12900,
  ok: true,
  credentials: { token: "sk_live_secret" },
};

describe("PayloadViewer (initial render)", () => {
  test("renders a labelled, typed tree with the top level expanded", () => {
    const html = renderToStaticMarkup(
      <PayloadViewer value={payload} ariaLabel="Webhook body" />,
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Webhook body"');
    expect(html).toContain('aria-expanded="true"'); // root open at depth 0
    expect(html).toContain("purchase.completed");
    expect(html).toContain("12900");
    expect(html).toContain('aria-label="Copy redacted payload"');
  });

  test("masks secret-bearing keys in the tree and never emits the secret", () => {
    const html = renderToStaticMarkup(
      <PayloadViewer value={payload} defaultExpandDepth={5} />,
    );
    expect(html).toContain('aria-label="redacted"');
    expect(html).toContain("[redacted]");
    expect(html).not.toContain("sk_live_secret");
  });

  test("scrubs credential-shaped strings in the tree and raw view", () => {
    const fixture = "synthetic-only";
    for (const value of [
      `password=${fixture}`,
      { message: `password=${fixture}` },
      [`password=${fixture}`],
    ]) {
      const html = renderToStaticMarkup(
        <PayloadViewer value={value} defaultExpandDepth={5} />,
      );
      expect(html).toContain("password=[REDACTED]");
      expect(html).not.toContain(fixture);
    }
  });

  test("additional keys preserve the default mask", () => {
    const html = renderToStaticMarkup(
      <PayloadViewer
        value={{
          password: "synthetic-password",
          internal: "synthetic-internal",
        }}
        redactKeys={["internal"]}
      />,
    );
    expect(html).not.toContain("synthetic-password");
    expect(html).not.toContain("synthetic-internal");
  });

  test("a custom redact set is honoured", () => {
    const html = renderToStaticMarkup(
      <PayloadViewer
        value={{ ssn: "123-45-6789", name: "Ada" }}
        redactKeys={["ssn"]}
        defaultExpandDepth={5}
      />,
    );
    expect(html).not.toContain("123-45-6789");
    expect(html).toContain("Ada");
  });
});

test("Raw and the rendered tree ignore payload serialization hooks", () => {
  let calls = 0;
  const value = {
    nested: {
      safe: 1,
      toJSON() {
        calls++;
        return { password: "synthetic-hook-output" };
      },
    },
  };
  const html = renderToStaticMarkup(
    <PayloadViewer value={value} defaultExpandDepth={5} />,
  );
  expect(calls).toBe(0);
  expect(html).not.toContain("synthetic-hook-output");
  expect(html).toContain("safe");
});

test("a credential in a property name is hidden in the tree, in Raw and in the copy", async () => {
  const key = ["sk", "proj", "KEYNAME123456789012345"].join("-");
  const other = ["sk", "proj", "OTHER0123456789012345"].join("-");
  const url = `postgres://admin:${"Zq7canary99"}@db.example/app`;
  const { container, document, unmount } = renderIntoJsdom(
    <PayloadViewer
      value={{ [key]: "one", [other]: "two", [url]: { latencyMs: 12 } }}
      defaultExpandDepth={5}
    />,
  );
  let copied = "";
  Object.defineProperty(document.defaultView!.navigator, "clipboard", {
    value: { writeText: async (text: string) => void (copied = text) },
  });
  try {
    await act(async () =>
      container.querySelector<HTMLElement>(".cs-payload__copy")!.click(),
    );
    const tree = container.querySelector(".cs-payload__tree")?.textContent;
    const raw = container.querySelector(".cs-payload__raw")?.textContent;
    for (const text of [tree, raw, copied]) {
      expect(text).not.toMatch(/KEYNAME|OTHER0|Zq7canary99/);
      expect(text).toContain("postgres://admin:[REDACTED]@db.example/app");
      expect(text).toContain("[REDACTED] (2)");
      expect(text).toContain("one");
      expect(text).toContain("two");
    }
    expect(container.innerHTML).not.toMatch(/KEYNAME|OTHER0|Zq7canary99/);
    expect(Object.keys(JSON.parse(copied))).toHaveLength(3);
  } finally {
    unmount();
  }
});
