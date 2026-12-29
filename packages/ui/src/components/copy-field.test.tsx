import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CopyField } from "./copy-field";

describe("CopyField", () => {
  test("renders a read-only labelled value with a copy button", () => {
    const html = renderToStaticMarkup(
      <CopyField value="sk_live_abc123" label="API key" />,
    );
    expect(html).toContain('aria-label="API key"');
    expect(html).toContain('value="sk_live_abc123"');
    expect(html).toContain("readOnly");
    expect(html).toContain('aria-label="Copy API key"');
    expect(html).toContain('role="status"');
  });

  test("secret mode omits the value and length from markup and rejects raw props", () => {
    const secret = "synthetic-secret-value";
    const rendered = (getValue: () => string) =>
      renderToStaticMarkup(
        <CopyField
          {...({ label: "Token", secret: true, getValue } as ComponentProps<
            typeof CopyField
          >)}
        />,
      );
    const first = rendered(() => {
      throw new Error("render must not request a secret");
    });
    expect(first).toBe(rendered(() => secret));
    expect(first).not.toContain(secret);
    expect(first).not.toContain("<input");
    expect(first).toContain('aria-hidden="true"');
    const legacy = {
      label: "Token",
      value: secret,
      secret: true,
    } as unknown as ComponentProps<typeof CopyField>;
    expect(() => renderToStaticMarkup(<CopyField {...legacy} />)).toThrow(
      "getValue",
    );
  });

  test("mono is on by default and can be turned off", () => {
    expect(renderToStaticMarkup(<CopyField value="x" label="l" />)).toContain(
      "data-mono",
    );
    expect(
      renderToStaticMarkup(<CopyField value="x" label="l" mono={false} />),
    ).not.toContain("data-mono");
  });
});

test("copy leaves a secret field masked after confirmation", async () => {
  const { container, document, unmount } = renderIntoJsdom(
    <CopyField
      {...({
        getValue: () => "synthetic-password",
        label: "Password",
        secret: true,
      } as ComponentProps<typeof CopyField>)}
    />,
  );
  let copied: string | undefined;
  Object.defineProperty(document.defaultView!.navigator, "clipboard", {
    value: {
      async writeText(value: string) {
        copied = value;
      },
    },
  });
  try {
    await act(async () => container.querySelector("button")!.click());
    expect(copied).toBe("synthetic-password");
    expect(container.querySelector("input")).toBeNull();
    expect(container.outerHTML).not.toContain("synthetic-password");
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "copied",
    );
  } finally {
    unmount();
  }
});
