import { describe, expect, test } from "bun:test";
import type { EvidencePackManifest } from "../pack-format.ts";
import { diffSnapshots } from "./diff.ts";
import { snapshotFromManifest, type ComplianceSnapshot } from "./types.ts";

function baseSnapshot(): ComplianceSnapshot {
  return [
    {
      controlId: "AUDIT.IMMUTABLE-LOG",
      collectorId: "substrate.audit-chain-integrity",
      status: "pass",
    },
    {
      controlId: "DATA-PROTECTION.DISPOSAL",
      collectorId: "substrate.worm-retention-floor",
      status: "pass",
    },
  ];
}

describe("diffSnapshots — golden case", () => {
  test("mutating one control's evidence yields exactly one transition", () => {
    const previous = baseSnapshot();
    const current: ComplianceSnapshot = previous.map((row) =>
      row.controlId === "DATA-PROTECTION.DISPOSAL"
        ? {
            ...row,
            status: "flagged" as const,
            reason: "retain_until short of the legal floor",
          }
        : row,
    );

    const transitions = diffSnapshots(previous, current);

    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toEqual({
      controlId: "DATA-PROTECTION.DISPOSAL",
      collectorId: "substrate.worm-retention-floor",
      from: "pass",
      to: "flagged",
      toReason: "retain_until short of the legal floor",
    });
  });

  test("identical snapshots yield no transitions", () => {
    const snapshot = baseSnapshot();
    expect(diffSnapshots(snapshot, snapshot)).toEqual([]);
  });

  test("a newly-appearing collector transitions from absent", () => {
    const previous = baseSnapshot();
    const current: ComplianceSnapshot = [
      ...previous,
      {
        controlId: "RISK-MANAGEMENT.AI-LIFECYCLE",
        collectorId: "substrate.ai-risk-register",
        status: "pass",
      },
    ];
    const transitions = diffSnapshots(previous, current);
    expect(transitions).toEqual([
      {
        controlId: "RISK-MANAGEMENT.AI-LIFECYCLE",
        collectorId: "substrate.ai-risk-register",
        from: "absent",
        to: "pass",
      },
    ]);
  });

  test("a retired collector transitions to absent", () => {
    const previous = baseSnapshot();
    const current: ComplianceSnapshot = previous.filter(
      (row) => row.collectorId !== "substrate.audit-chain-integrity",
    );
    const transitions = diffSnapshots(previous, current);
    expect(transitions).toEqual([
      {
        controlId: "AUDIT.IMMUTABLE-LOG",
        collectorId: "substrate.audit-chain-integrity",
        from: "pass",
        to: "absent",
      },
    ]);
  });

  test("deterministic regardless of input row order", () => {
    const previous = baseSnapshot();
    const current: ComplianceSnapshot = previous.map((row) => ({
      ...row,
      status: "flagged" as const,
      reason: "reordered mutation",
    }));

    const forward = diffSnapshots(previous, [...current].reverse());
    const reversed = diffSnapshots([...previous].reverse(), current);
    expect(forward).toEqual(reversed);
    expect(forward.map((t) => t.controlId)).toEqual([
      "AUDIT.IMMUTABLE-LOG",
      "DATA-PROTECTION.DISPOSAL",
    ]);
  });

  test("a check that stays flagged with a new reason emits a flagged->flagged transition", () => {
    const previous: ComplianceSnapshot = [
      {
        controlId: "DATA-PROTECTION.TENANT-ISOLATION",
        collectorId: "substrate.rls-force",
        status: "flagged",
        reason: "table A missing FORCE RLS",
      },
    ];
    const current: ComplianceSnapshot = [
      {
        controlId: "DATA-PROTECTION.TENANT-ISOLATION",
        collectorId: "substrate.rls-force",
        status: "flagged",
        reason: "table A, table B missing FORCE RLS",
      },
    ];
    expect(diffSnapshots(previous, current)).toEqual([
      {
        controlId: "DATA-PROTECTION.TENANT-ISOLATION",
        collectorId: "substrate.rls-force",
        from: "flagged",
        to: "flagged",
        toReason: "table A, table B missing FORCE RLS",
      },
    ]);
  });

  test("a check that stays flagged with the same reason emits no transition", () => {
    const flagged: ComplianceSnapshot = [
      {
        controlId: "DATA-PROTECTION.TENANT-ISOLATION",
        collectorId: "substrate.rls-force",
        status: "flagged",
        reason: "table A missing FORCE RLS",
      },
    ];
    expect(diffSnapshots(flagged, flagged)).toEqual([]);
  });

  test("snapshotFromManifest combines duplicate (controlId, collectorId) rows so flagged overrides pass regardless of order", () => {
    const makeManifest = (
      items: EvidencePackManifest["controls"][number]["evidence"],
    ): EvidencePackManifest => ({
      formatVersion: "2",
      tenantId: "tenant-1",
      framework: { id: "soc2-tsc", title: "SOC 2", version: "2026.1" },
      chainAnchor: { length: 1, tipHash: "a".repeat(64) },
      controls: [
        {
          controlId: "DATA-PROTECTION.DISPOSAL",
          title: "Disposal",
          family: "Data Protection",
          statement: "Data is disposed of cleanly.",
          crosswalk: [],
          evidence: items,
          readiness: items.some((i) => i.status === "flagged")
            ? "gap"
            : "ready",
        },
      ],
      summary: {
        totalControls: 1,
        controlsReady: items.some((i) => i.status === "flagged") ? 0 : 1,
        controlsWithGaps: items.some((i) => i.status === "flagged") ? 1 : 0,
        totalEvidenceItems: items.length,
        posture: "1 controls checked",
      },
      crosswalkRollup: { cells: [] },
    });

    const passItem = {
      collectorId: "substrate.worm-retention-floor",
      title: "WORM retention",
      summary: "file B passes",
      status: "pass" as const,
      facts: { key: "b" },
      manualSlots: [],
    };
    const flaggedItem = {
      collectorId: "substrate.worm-retention-floor",
      title: "WORM retention",
      summary: "file A fails",
      status: "flagged" as const,
      reason: "file A retention short",
      facts: { key: "a" },
      manualSlots: [],
    };
    const flaggedItem2 = {
      collectorId: "substrate.worm-retention-floor",
      title: "WORM retention",
      summary: "file C fails",
      status: "flagged" as const,
      reason: "file C retention short",
      facts: { key: "c" },
      manualSlots: [],
    };

    const night1 = snapshotFromManifest(makeManifest([passItem, passItem]));
    const night2FlagThenPass = snapshotFromManifest(
      makeManifest([flaggedItem, passItem]),
    );
    const night2PassThenFlag = snapshotFromManifest(
      makeManifest([passItem, flaggedItem]),
    );

    expect(night2FlagThenPass).toEqual(night2PassThenFlag);
    expect(night2FlagThenPass).toEqual([
      {
        controlId: "DATA-PROTECTION.DISPOSAL",
        collectorId: "substrate.worm-retention-floor",
        status: "flagged",
        reason: "file A retention short",
      },
    ]);
    expect(diffSnapshots(night1, night2FlagThenPass)).toEqual([
      {
        controlId: "DATA-PROTECTION.DISPOSAL",
        collectorId: "substrate.worm-retention-floor",
        from: "pass",
        to: "flagged",
        toReason: "file A retention short",
      },
    ]);

    // Multiple flagged items for the same collector join reasons deterministically and stay <= 2000 chars.
    const bothOrdersA = snapshotFromManifest(
      makeManifest([flaggedItem2, flaggedItem]),
    );
    const bothOrdersB = snapshotFromManifest(
      makeManifest([flaggedItem, flaggedItem2]),
    );
    expect(bothOrdersA).toEqual(bothOrdersB);
    expect(bothOrdersA[0]?.reason).toBe(
      "file A retention short; file C retention short",
    );

    // Adding one more failing reason past the 2000-char join cutoff still produces a distinct
    // snapshot reason and emits a flagged -> flagged drift transition.
    const longFlags = Array.from({ length: 80 }, (_, i) => ({
      collectorId: "substrate.worm-retention-floor",
      title: "WORM retention",
      summary: `file ${String(i)} fails`,
      status: "flagged" as const,
      reason: `object_${String(i).padStart(3, "0")} retention_short_of_floor`,
      facts: { key: String(i) },
      manualSlots: [],
    }));
    const snapA = snapshotFromManifest(makeManifest(longFlags));
    const snapB = snapshotFromManifest(
      makeManifest([
        ...longFlags,
        {
          collectorId: "substrate.worm-retention-floor",
          title: "WORM retention",
          summary: "file 999 fails",
          status: "flagged" as const,
          reason: "object_999 retention_short_of_floor",
          facts: { key: "999" },
          manualSlots: [],
        },
      ]),
    );
    expect(snapA[0]?.reason).not.toBe(snapB[0]?.reason);
    expect(diffSnapshots(snapA, snapB)).toHaveLength(1);
  });
});
