// Catalog-mark integrity: every module must resolve through the bespoke registry rather than the
// generic `boxes` fallback.
import { describe, expect, test } from "bun:test";

import { moduleMark } from "./marks";
import { MODULES } from "./catalog";

describe("catalog module marks", () => {
  test("every module resolves to a non-fallback mark", () => {
    const fallbackIds = MODULES.filter(
      ({ id }) => moduleMark(id) === "boxes",
    ).map(({ id }) => id);
    expect(fallbackIds).toEqual([]);
  });

  test("three modules map to their own glyphs", () => {
    expect(moduleMark("access-review")).toBe("access-review");
    expect(moduleMark("risk-register")).toBe("risk-register");
    expect(moduleMark("trust-page")).toBe("trust-page");
  });
});
