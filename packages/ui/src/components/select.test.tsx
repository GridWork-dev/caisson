import { renderIntoJsdom } from "@caisson-sh/testing";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { Select } from "./select";

const options = [
  { value: "asc", label: "Ascending" },
  { value: "desc", label: "Descending", disabled: true },
];

describe("Select", () => {
  test("renders a native select with the given options", () => {
    const html = renderToStaticMarkup(
      <Select
        options={options}
        aria-label="Sort direction"
        defaultValue="asc"
      />,
    );
    expect(html).toContain("<select");
    expect(html).toContain('aria-label="Sort direction"');
    expect(html).toContain(">Ascending<");
    expect(html).toMatch(/<option value="desc" disabled/);
  });

  test("placeholder renders a disabled empty option", () => {
    const html = renderToStaticMarkup(
      <Select options={options} placeholder="Choose…" aria-label="x" />,
    );
    expect(html).toMatch(/<option value="" disabled[^>]*>Choose/);
  });

  test("invalid sets aria-invalid + the data hook", () => {
    const html = renderToStaticMarkup(
      <Select options={options} invalid aria-label="x" />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("data-invalid");
  });
});

test("a placeholder leaves the field unselected until an explicit choice", () => {
  const { container, dom, unmount } = renderIntoJsdom(
    <form>
      <Select
        name="direction"
        options={options}
        placeholder="Choose a direction"
        required
      />
      <Select
        name="defaulted"
        options={options}
        placeholder="Choose"
        defaultValue="asc"
      />
      <Select name="multiple" options={options} placeholder="Choose" multiple />
      <Select
        name="controlled"
        options={options}
        placeholder="Choose"
        value="asc"
        onChange={() => {}}
      />
    </form>,
  );
  try {
    const form = container.querySelector("form")!;
    const select = form.querySelector<HTMLSelectElement>('[name="direction"]')!;
    const submitted = new dom.window.FormData(form);
    expect(select.value).toBe("");
    expect(select.selectedOptions[0]?.textContent).toBe("Choose a direction");
    expect(select.selectedOptions[0]?.disabled).toBe(true);
    expect(select.validity.valueMissing).toBe(true);
    // jsdom can include a selected disabled option as an empty field.
    expect(submitted.get("direction") ?? "").toBe("");
    expect(submitted.has("multiple")).toBe(false);
    expect(submitted.get("defaulted")).toBe("asc");
    expect(submitted.get("controlled")).toBe("asc");
  } finally {
    unmount();
  }
});
