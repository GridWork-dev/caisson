import { renderIntoJsdom } from "@caisson-sh/testing";
import { expect, test } from "bun:test";

import { AppShell } from "./app-shell";

test("each mobile navigation is linked to its own trigger and Escape returns focus", () => {
  const fixture = (
    <AppShell nav={[{ label: "Docs", href: "#docs" }]}>
      <p>Content</p>
    </AppShell>
  );
  const { container, document, dom, act, unmount } = renderIntoJsdom(
    <>
      {fixture}
      {fixture}
    </>,
  );
  try {
    const [first, second] = container.querySelectorAll<HTMLButtonElement>(
      ".cs-shell__menu-toggle",
    );
    expect(first!.getAttribute("aria-controls")).not.toBe(
      second!.getAttribute("aria-controls"),
    );
    act(() => first!.click());
    const link = container.querySelector("a")!;
    act(() => {
      link.focus();
      link.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    expect(first!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(first!);
  } finally {
    unmount();
  }
});

test("the mobile scrim and topbar stay in the drawer focus boundary", () => {
  const { container, document, act, unmount } = renderIntoJsdom(
    <AppShell
      nav={[{ label: "Docs", href: "#docs" }]}
      topBar={<button>Account</button>}
    >
      <p>Content</p>
    </AppShell>,
  );
  try {
    const toggle = container.querySelector<HTMLButtonElement>(
      ".cs-shell__menu-toggle",
    )!;
    const top = container.querySelector<HTMLButtonElement>(
      ".cs-shell__topbar-slot button",
    )!;
    const link = container.querySelector("a")!;
    act(() => toggle.click());
    const scrim =
      container.querySelector<HTMLButtonElement>(".cs-shell__scrim")!;
    act(() => link.focus());
    act(() => top.focus());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => link.focus());
    act(() => scrim.focus());
    expect(scrim.isConnected).toBe(true);
    act(() => scrim.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  } finally {
    unmount();
  }
});
