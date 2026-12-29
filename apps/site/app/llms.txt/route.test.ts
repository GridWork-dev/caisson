import { test, expect, describe } from "bun:test";

import { GET } from "./route";
import { BASE_PACKAGES } from "@/lib/base-substrate";

// llms.txt is quoted verbatim by answer engines. These pin what must stay true: the licensing line
// matches the package list, and nothing here points at a purchase path or a page that is gone.

const body = await (await GET()).text();

describe("llms.txt", () => {
  test("has exactly one H1", () => {
    expect(body.match(/^# /gm)?.length).toBe(1);
    expect(body.startsWith("# Caisson")).toBeTrue();
  });

  test("states the base licensing with the count from the package list", () => {
    expect(body).toContain(`${BASE_PACKAGES.length}-package Base substrate`);
    expect(body).toContain("Apache-2.0");
    for (const pkg of BASE_PACKAGES)
      expect(body).toContain(`@caisson-sh/${pkg}`);
  });

  test("links the docs and the marketplace", () => {
    for (const path of [
      "(/docs)",
      "(/docs/getting-started)",
      "(/marketplace)",
    ]) {
      expect(body).toContain(path);
    }
  });

  test("the AI agent governance section leads with the framing and resolves real modules", () => {
    expect(body).toContain("## AI agent governance");
    // Scoped to the section, not the whole body: `## Modules` lists every module, so a whole-body
    // `includes` is true for these slugs no matter what this section contains.
    const section = body.split("## AI agent governance")[1]?.split("\n## ")[0];
    expect(section).toBeDefined();
    for (const slug of [
      "agent-kernel",
      "agent-runner",
      "tool-exec",
      "agent-trajectory",
      "guardrails",
      "prompt-registry",
      "ai-meter",
    ]) {
      expect({
        slug,
        inSection: section?.includes(`(/marketplace/modules/${slug})`),
      }).toEqual({ slug, inSection: true });
    }
  });

  test("points at no purchase path and no retired route", () => {
    for (const retired of [
      "buy now",
      "(/cart",
      "(/dashboard",
      "(/compare",
      "(/glossary",
      "(/legal/license",
      "(/marketplace/plans",
    ]) {
      expect({
        retired,
        present: body.toLowerCase().includes(retired),
      }).toEqual({
        retired,
        present: false,
      });
    }
    expect(body.match(/\$\d[\d,]*/g)).toBeNull();
  });
});
