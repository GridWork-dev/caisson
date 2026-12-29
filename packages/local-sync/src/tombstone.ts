import type { Changeset } from "./port.ts";
import {
  compareRowKeys,
  mergeWinners,
  type ReconciledRow,
} from "./reconcile.ts";
import type { HlcStamp } from "./clock.ts";

/** A winning deletion. Keep it until all replicas have observed the delete. */
export interface Tombstone {
  readonly table: string;
  readonly pk: string;
  readonly stamp: HlcStamp;
}

export interface TombstoneReconcileResult {
  readonly live: ReconciledRow[];
  readonly tombstones: Tombstone[];
}

export interface StampedRow extends ReconciledRow {
  readonly stamp: HlcStamp;
}

/** The last winning change per row for a single tenant. Persist this state between batches. */
export interface ReconcileState {
  readonly tenantId: string;
  readonly live: readonly StampedRow[];
  readonly tombstones: readonly Tombstone[];
}

/**
 * Merge a snapshot of the supplied histories over prior tombstones. Include each previously
 * observed live winner in the input history. For incremental batches, use
 * `reconcileIncremental`, which carries the live winners between rounds.
 */
export function reconcileWithTombstones(
  prior: readonly Tombstone[],
  changesets: readonly Changeset[],
): TombstoneReconcileResult {
  const tenantId = changesets[0]?.tenantId;
  if (tenantId === undefined) {
    return { live: [], tombstones: [...prior].sort(compareRowKeys) };
  }
  const state = reconcileIncremental(
    { tenantId, live: [], tombstones: prior },
    changesets,
  );
  return {
    live: state.live.map(({ table, pk, values }) => ({ table, pk, values })),
    tombstones: [...state.tombstones],
  };
}

/**
 * Apply newly received changes to the previous winners. Start with the tenant id and empty
 * arrays only for an empty replica or when replaying its full history. Persist the returned
 * state with the applied rows and watermarks. Validate batches with `ChangesetLog.integrate`
 * before merging them into a local file.
 */
export function reconcileIncremental(
  prior: ReconcileState,
  changesets: readonly Changeset[],
): ReconcileState {
  const winners = mergeWinners(
    changesets,
    [
      ...prior.tombstones.map((row) => ({
        ...row,
        op: "delete" as const,
        values: null,
      })),
      ...prior.live.map((row) => ({ ...row, op: "upsert" as const })),
    ],
    prior.tenantId,
  );
  const live: StampedRow[] = [];
  const tombstones: Tombstone[] = [];
  for (const { table, pk, op, values, stamp } of winners) {
    if (op === "delete") tombstones.push({ table, pk, stamp });
    else if (values !== null) live.push({ table, pk, values, stamp });
  }
  return { tenantId: prior.tenantId, live, tombstones };
}

/**
 * Remove tombstones strictly older than `horizon`, the convergence watermark. Advance it
 * only after all replicas have observed the deletes. Collecting earlier can resurrect a row.
 */
export function gcTombstones(
  tombstones: readonly Tombstone[],
  horizon: number,
): Tombstone[] {
  return tombstones
    .filter((t) => t.stamp.physical >= horizon)
    .sort(compareRowKeys);
}
