import { llms } from "fumadocs-core/source";

import { source } from "@/lib/source";
import { BASE_PACKAGES, basePackagesScoped } from "@/lib/base-substrate";
import { MODULE_PAGES } from "@/lib/module-pages";

/** The modules that make up the AI-agent-governance surface, in reading order. Slugs, not copies:
 *  the one-liners come from MODULE_PAGES so this section can never describe a module differently
 *  from its own page. An unknown slug throws at module load — a retired or renamed module fails
 *  the build rather than shipping a dead link into the file answer engines read. */
const AGENT_GOVERNANCE_SLUGS = [
  "agent-kernel",
  "agent-runner",
  "tool-exec",
  "agent-trajectory",
  "guardrails",
  "prompt-registry",
  "ai-meter",
] as const;

function agentGovernanceModules(): ReadonlyArray<
  (typeof MODULE_PAGES)[number]
> {
  return AGENT_GOVERNANCE_SLUGS.map((slug) => {
    const page = MODULE_PAGES.find((m) => m.slug === slug);
    if (page === undefined) {
      throw new Error(
        `llms.txt: unknown agent-governance module slug "${slug}"`,
      );
    }
    return page;
  });
}

// An index for language models: a Caisson preamble with the marketplace hub and one line per module
// page (the docs index does not cover those), then the Fumadocs docs tree with its top heading
// demoted one level so the file has a single title. MODULE_PAGES is the same record the sitemap and
// the module pages render, so a catalog change lands here with no second edit.
export const dynamic = "force-static";

const PREAMBLE = [
  "# Caisson",
  "",
  "> TypeScript packages for regulated software and AI agent governance: fail-closed Postgres RLS, S3 Object-Lock WORM, an append-only audit chain, and a governed-agent kernel with an agent runner and a default-deny tool-execution gate — shipped as a composable base plus five module families.",
  "",
  "## Licensing",
  "",
  // Counted and named from lib/base-substrate.ts, the same const the marketing copy reads, so this
  // can never claim a package set the site contradicts.
  `The ${BASE_PACKAGES.length}-package Base substrate is Apache-2.0 — free to use, read, and redistribute under those terms: ${basePackagesScoped()}.`,
  "",
  "## Documentation",
  "",
  "- [Documentation](/docs): the full docs tree, indexed below.",
  "- [Getting started](/docs/getting-started): install and first run.",
  "",
  "## Marketplace",
  "",
  "- [Marketplace](/marketplace): Every module family and module on one surface, each with its docs and a live in-browser demo.",
  "",
  "## AI agent governance",
  "",
  // The Modules section below already lists these, but an engine classifying the product for
  // "governance for AI coding agents" reads section headings, not a flat catalog. Resolved from
  // MODULE_PAGES by slug rather than restated, so a renamed or retired module breaks the build
  // here instead of leaving a dead link (agentGovernanceModules throws on an unknown slug).
  "Governance for AI coding agents and the code they produce, shipped as installable modules rather than a hosted service — the agent runs against your own infrastructure and the evidence stays in your database.",
  "",
  ...agentGovernanceModules().map(
    (m) => `- [${m.slug}](/marketplace/modules/${m.slug}): ${m.heroOneLiner}`,
  ),
  "",
  "## Modules",
  "",
  ...MODULE_PAGES.map(
    (m) => `- [${m.slug}](/marketplace/modules/${m.slug}): ${m.heroOneLiner}`,
  ),
].join("\n");

export function GET() {
  // Demote EVERY top-level heading fumadocs emits to H2, so the composed file has exactly one H1
  // (the preamble's "# Caisson"). `/^# /gm` matches only true H1 lines (hash + space) at any line
  // start — H2s (`## `) and deeper are untouched (their second char is `#`, not a space). Robust
  // to fumadocs changing its header text/count: there is no path back to a second H1.
  const docs = llms(source).index().replace(/^# /gm, "## ");
  return new Response(`${PREAMBLE}\n\n${docs}`);
}
