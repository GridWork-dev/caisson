// src/facts.ts — flatten an evidence pack into the flat scalar fact record the allowlist redaction
// (`@caisson-sh/artifact-render`'s `redactToAllowlist`) operates over, plus the default allowlist.
//
// ALLOWLIST-BASED REDACTION IS STRICT: a field absent from the allowlist NEVER renders — no
// exceptions, no "safe by construction" carve-out for a content class. `flattenManifestFacts`
// therefore defines the UNIVERSE of facts a trust page could possibly render; `generateTrustPage`'s
// caller decides which of them actually reach the page by widening `allowlist` beyond the default.
import type { EvidencePackManifest } from "@caisson-sh/compliance-core";
import type { FlatFacts } from "@caisson-sh/artifact-render";

/**
 * The sentinel allowlist entry (not a fact key) that gates whether the crosswalk-rollup citation-row
 * table renders at all. The rollup cells are Caisson's own product-mapping content (framework,
 * reference, claim, status — never tenant-private data), but the allowlist rule is absolute: absent
 * from the allowlist, it renders nothing, so even this coarse-grained section is opt-in. NOTE: opting
 * in also exposes each cell's `canonicalControlIds` — the internal Caisson canonical control id(s),
 * e.g. `AUDIT.IMMUTABLE-LOG` — via the rendered row's `evidencePointer` field in the JSON output.
 */
export const CROSSWALK_ROLLUP_ROWS_KEY = "crosswalkRollup.rows";

/** Additional opt-in for verbatim crosswalk caveats, which can contain caller-supplied text. */
export const CROSSWALK_ROLLUP_NOTES_KEY = "crosswalkRollup.notes";

/**
 * The minimal, documented default allowlist: aggregate posture only. No tenant id, no raw chain-anchor
 * hash, no per-control detail, no crosswalk-rollup table — a caller opts into any of those explicitly.
 */
export const DEFAULT_TRUST_PAGE_ALLOWLIST: readonly string[] = [
  "framework.title",
  "framework.version",
  "summary.posture",
  "summary.totalControls",
  "summary.controlsReady",
  "summary.controlsWithGaps",
];

/**
 * Flatten an evidence-pack manifest into a flat `key -> scalar` fact record. Every field a trust page
 * could ever show lives here, dot-namespaced (`framework.title`, `controls.byId.AUDIT.IMMUTABLE-LOG.readiness`, …) — this is
 * the ceiling `redactToAllowlist` filters down from, never the floor. Pure; no I/O, no clock.
 */
export function flattenManifestFacts(
  manifest: EvidencePackManifest,
): FlatFacts {
  const facts: Record<string, string | number | boolean> = {
    tenantId: manifest.tenantId,
    "framework.id": manifest.framework.id,
    "framework.title": manifest.framework.title,
    "framework.version": manifest.framework.version,
    "chainAnchor.length": manifest.chainAnchor.length,
    "chainAnchor.tipHash": manifest.chainAnchor.tipHash,
    "summary.totalControls": manifest.summary.totalControls,
    "summary.controlsReady": manifest.summary.controlsReady,
    "summary.controlsWithGaps": manifest.summary.controlsWithGaps,
    "summary.totalEvidenceItems": manifest.summary.totalEvidenceItems,
    "summary.posture": manifest.summary.posture,
  };
  for (const control of manifest.controls) {
    const prefix = `controls.byId.${control.controlId}`;
    if (Object.hasOwn(facts, `${prefix}.controlId`)) {
      throw new Error(
        `Trust page has a duplicate control id: ${control.controlId}`,
      );
    }
    facts[`${prefix}.controlId`] = control.controlId;
    facts[`${prefix}.title`] = control.title;
    facts[`${prefix}.readiness`] = control.readiness;
  }
  return facts;
}
