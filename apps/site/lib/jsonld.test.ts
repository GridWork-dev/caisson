import { describe, expect, test } from "bun:test";

import { rootGraph, serializeJsonLd } from "./jsonld.ts";

describe("root graph", () => {
  test("describes the website and claims no organization", () => {
    expect(rootGraph["@graph"].map((n) => n["@type"])).toEqual(["WebSite"]);
    expect(serializeJsonLd(rootGraph)).not.toMatch(
      /Organization|publisher|founder|sameAs/,
    );
  });

  test("serializes without breaking out of the script element", () => {
    expect(serializeJsonLd({ a: "</script>" })).not.toContain("</script>");
  });
});
