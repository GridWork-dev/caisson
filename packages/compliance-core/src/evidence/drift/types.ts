// src/evidence/drift/types.ts — the compliance drift monitor's snapshot projection.
//
// A ComplianceSnapshot is the smallest deterministic projection of a generated EvidencePackManifest
// the diff engine needs: one row per (controlId, collectorId) evidence item, carrying its status
// and (for a flagged item) its recorded reason. DERIVED from the manifest, never asserted
// independently — the same "derived not asserted" discipline `pack-format.ts` already enforces for
// readiness and summary counts. The caller stores whatever `snapshotFromManifest` returns and hands
// the previous one back in on the next scheduled run.
import type { EvidencePackManifest } from "../pack-format.ts";

export type EvidenceItemStatus = "pass" | "flagged";

export interface ControlEvidenceSnapshot {
  readonly controlId: string;
  readonly collectorId: string;
  readonly status: EvidenceItemStatus;
  /** Present iff `status === "flagged"` (mirrors `manifestEvidenceItem`'s own invariant). */
  readonly reason?: string;
}

/** One run's projected evidence rows, sorted `(controlId, collectorId)` — deterministic, so two runs
 *  over identical evidence project to byte-identical arrays (golden-testable). */
export type ComplianceSnapshot = readonly ControlEvidenceSnapshot[];

const MAX_REASON_LENGTH = 2000;
const TRUNCATION_SUFFIX = " ... (truncated)";

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function shortReasonDigest(reason: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < reason.length; i += 1) {
    const c = reason.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i * 31), 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 13;
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  ).slice(0, 12);
}

function boundReason(reason: string): string {
  if (reason.length <= MAX_REASON_LENGTH) return reason;
  const suffix = ` [${shortReasonDigest(reason)}]${TRUNCATION_SUFFIX}`;
  return `${reason.slice(0, MAX_REASON_LENGTH - suffix.length)}${suffix}`;
}

/**
 * Project a generated pack's manifest down to its snapshot rows. Pure.
 *
 * When a control carries multiple evidence items from the same collector (for example, one
 * retention check per locked object), rows sharing `(controlId, collectorId)` are combined so
 * worst status (`flagged`) wins and unique reasons are joined in sorted order within the
 * 2000-character baseline limit.
 */
export function snapshotFromManifest(
  manifest: EvidencePackManifest,
): ComplianceSnapshot {
  const byKey = new Map<
    string,
    {
      readonly controlId: string;
      readonly collectorId: string;
      flagged: boolean;
      readonly reasons: Set<string>;
    }
  >();

  for (const control of manifest.controls) {
    for (const item of control.evidence) {
      const key = `${control.controlId}\0${item.collectorId}`;
      let acc = byKey.get(key);
      if (acc === undefined) {
        acc = {
          controlId: control.controlId,
          collectorId: item.collectorId,
          flagged: false,
          reasons: new Set<string>(),
        };
        byKey.set(key, acc);
      }
      const missingRequired = item.manualSlots
        .filter((s) => s.required && !s.filled)
        .map((s) => `missing required attachment "${s.id}" (${s.label})`);
      if (item.status === "flagged" || missingRequired.length > 0) {
        acc.flagged = true;
        if (item.reason !== undefined) {
          acc.reasons.add(item.reason);
        }
        for (const msg of missingRequired) {
          acc.reasons.add(msg);
        }
      }
    }
  }

  const rows: ControlEvidenceSnapshot[] = [];
  for (const acc of byKey.values()) {
    if (acc.flagged) {
      const sortedReasons = [...acc.reasons].sort(cmp);
      const combinedReason =
        sortedReasons.length > 0
          ? boundReason(sortedReasons.join("; "))
          : undefined;
      rows.push({
        controlId: acc.controlId,
        collectorId: acc.collectorId,
        status: "flagged",
        ...(combinedReason !== undefined ? { reason: combinedReason } : {}),
      });
    } else {
      rows.push({
        controlId: acc.controlId,
        collectorId: acc.collectorId,
        status: "pass",
      });
    }
  }
  return rows.sort(
    (a, b) =>
      cmp(a.controlId, b.controlId) || cmp(a.collectorId, b.collectorId),
  );
}
