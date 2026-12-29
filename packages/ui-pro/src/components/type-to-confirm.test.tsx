import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { TypeToConfirm } from "./type-to-confirm";

describe("TypeToConfirm (initial render)", () => {
  test("renders the arming prompt with confirm disabled until typed", () => {
    const html = renderToStaticMarkup(
      <TypeToConfirm
        open
        title="Delete account"
        message="This is irreversible."
        confirmationPhrase="acme-prod"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Delete account"'); // Dialog label
    expect(html).toContain("acme-prod"); // the phrase to type
    expect(html).toContain('aria-label="Type acme-prod to confirm"');
    // confirm starts disabled (nothing typed) and danger-toned by default
    expect(html).toContain('data-tone="danger"');
    expect(html).toMatch(
      /data-tone="danger"[^>]*disabled|disabled[^>]*data-tone="danger"/,
    );
  });

  test("busy state disables inputs and shows a working label", () => {
    const html = renderToStaticMarkup(
      <TypeToConfirm
        open
        title="Delete"
        message="x"
        confirmationPhrase="x"
        state="busy"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Working…");
  });

  test("a result state renders an announced banner", () => {
    const html = renderToStaticMarkup(
      <TypeToConfirm
        open
        title="Delete"
        message="x"
        confirmationPhrase="x"
        state="err"
        resultMessage="Revoke failed."
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('data-state="err"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Revoke failed.");
  });
});

test("Enter in the arming field prevents the browser's default activation", () => {
  let confirms = 0;
  const { container, dom, act, unmount } = renderIntoJsdom(
    <TypeToConfirm
      open
      title="Remove item"
      message="Confirm removal"
      confirmationPhrase="item"
      onCancel={() => {}}
      onConfirm={() => {
        confirms += 1;
      }}
    />,
  );
  const input = container.querySelector("input")!;
  // React may initialize its legacy change-event fallback before jsdom is mounted.
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  try {
    const key = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.focus();
      input.dispatchEvent(key);
    });
    expect(key.defaultPrevented).toBe(true);
    expect(confirms).toBe(0);
  } finally {
    act(() => input.blur());
    unmount();
  }
});

test("a successful confirmation preserves focusable input while blocking another action", () => {
  const html = renderToStaticMarkup(
    <TypeToConfirm
      open
      title="Remove item"
      message="Confirm removal"
      confirmationPhrase="item"
      state="ok"
      resultMessage="Item removed"
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  expect(html).toMatch(/<input[^>]*readOnly/);
  expect(html).not.toMatch(/<input[^>]*disabled/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Confirm<\/button>/);
  expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>Cancel<\/button>/);
});

test("an empty confirmation phrase leaves the confirm button disabled", () => {
  const html = renderToStaticMarkup(
    <TypeToConfirm
      open
      title="Remove item"
      message="Confirm removal"
      confirmationPhrase=""
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Confirm<\/button>/);
});
