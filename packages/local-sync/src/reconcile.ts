// src/sync/reconcile.ts — the LWW/CRDT merge core (pins the sync-conflict goldens). A PURE,
// DETERMINISTIC reduction over the per-replica changelogs of ONE tenant (one file per tenant: every
// changeset shares a `tenantId`, replicas differ only by `replicaId`) into the converged set of
// LIVE rows. The local canonical store is the convergence target: after a sync round-trip both
// replicas reach exactly this set.
//
// The merge is a last-writer-wins register per `(table, pk)`, keyed by the hybrid logical clock
// (`clock.ts`): the winning change is the one with the greatest `HlcStamp` — physical (`updatedAt`)
// then node (`replicaId`) then counter (`seq`). Distinct changes with distinct stamps give the
// same winner in any input order. A `delete` that wins is
// a tombstone: the row is EXCLUDED from the live set and a lower-keyed concurrent `upsert` does NOT
// resurrect it. `tombstone.ts` layers persistence + horizon GC on top; this core already enforces
// no-resurrection by construction (a losing upsert is simply not the winner).
//
// Use `ChangesetLog.integrate` to validate peer changesets, check the tenant and advance the receiving
// clock before merging. The cross-tenant guard below is
// defense-in-depth: a caller bug that mixed two tenants' files fails closed rather than silently merging.
import type { Changeset, ChangeOp, RowValues } from "./port.ts";
import { TenancyError } from "@caisson-sh/kernel";
import { compareStamps, stampFromEntry, type HlcStamp } from "./clock.ts";

/**
 * One converged live row: the winning `upsert`'s full column values for a `(table, pk)`. The reconciled
 * set is sorted ascending by `table` then `pk`, so two replicas serialize byte-equal.
 */
export interface ReconciledRow {
  readonly table: string;
  readonly pk: string;
  readonly values: RowValues;
}

/** An internal LWW register entry shared by snapshot and incremental merges. */
export interface Winner {
  readonly table: string;
  readonly pk: string;
  readonly op: ChangeOp;
  readonly values: RowValues | null;
  readonly stamp: HlcStamp;
}

/**
 * Reconcile the per-replica changelogs of one tenant into the converged set of live rows. Pure and
 * deterministic: the result depends only on the changesets' content, never on their order. LWW per
 * `(table, pk)` by greatest HLC stamp; a winning `delete` tombstones the row (excluded, no resurrection).
 *
 * Fails closed with `TenancyError` (404, never 403 — never echo a tenant id) if the changesets do
 * not all share one `tenantId`: a cross-tenant merge is a partition breach, not a no-op.
 */
export function reconcileReplicas(
  changesets: readonly Changeset[],
): ReconciledRow[] {
  return mergeWinners(changesets).flatMap(({ table, pk, op, values }) =>
    op === "upsert" && values !== null ? [{ table, pk, values }] : [],
  );
}

export function compareRowKeys(
  a: Pick<ReconciledRow, "table" | "pk">,
  b: Pick<ReconciledRow, "table" | "pk">,
): number {
  if (a.table !== b.table) return a.table < b.table ? -1 : 1;
  if (a.pk !== b.pk) return a.pk < b.pk ? -1 : 1;
  return 0;
}

export function mergeWinners(
  changesets: readonly Changeset[],
  prior: readonly Winner[] = [],
  tenantId?: string,
): Winner[] {
  const winners = new Map<string, Map<string, Winner>>();

  function consider(winner: Winner): void {
    let byPk = winners.get(winner.table);
    if (byPk === undefined) {
      byPk = new Map<string, Winner>();
      winners.set(winner.table, byPk);
    }
    const current = byPk.get(winner.pk);
    if (
      current === undefined ||
      compareStamps(winner.stamp, current.stamp) > 0
    ) {
      byPk.set(winner.pk, winner);
    }
  }

  for (const winner of prior) consider(winner);
  for (const cs of changesets) {
    tenantId ??= cs.tenantId;
    if (cs.tenantId !== tenantId) {
      throw new TenancyError("cannot reconcile changesets across tenants", {
        reason: "tenant-partition",
      });
    }
    for (const entry of cs.entries) {
      const { table, pk, op, values } = entry;
      consider({
        table,
        pk,
        op,
        values,
        stamp: stampFromEntry(entry, cs.replicaId),
      });
    }
  }
  return [...winners.values()]
    .flatMap((byPk) => [...byPk.values()])
    .sort(compareRowKeys);
}
