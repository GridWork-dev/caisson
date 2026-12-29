import { expect, test } from "bun:test";
import { TenancyError } from "@caisson-sh/kernel";
import { reconcileIncremental, type ReconcileState } from "./index.ts";
import type { Changeset } from "./port.ts";

const empty: ReconcileState = { tenantId: "tenant", live: [], tombstones: [] };

function batch(
  replicaId: string,
  updatedAt: number,
  value: string | null,
  pk = "k",
): Changeset {
  return {
    tenantId: empty.tenantId,
    replicaId,
    until: 1,
    entries: [
      {
        table: "docs",
        pk,
        op: value === null ? "delete" : "upsert",
        values: value === null ? null : { value },
        updatedAt,
        seq: 1,
      },
    ],
  };
}

test.each(["stale edit", null])(
  "preserves newer rows across a late change (%s)",
  (value) => {
    const changes = [
      batch("a", 2_000, "latest"),
      batch("b", 1_000, "untouched", "other"),
      batch("c", 1_500, value),
    ];
    const mergeOneAtATime = (batches: Changeset[]) =>
      batches.reduce(
        (state, next) => reconcileIncremental(state, [next]),
        empty,
      );
    const merged = mergeOneAtATime(changes);
    expect(merged.live.map(({ values }) => values)).toEqual([
      { value: "latest" },
      { value: "untouched" },
    ]);
    expect(merged.tombstones).toEqual([]);
    expect(mergeOneAtATime([...changes].reverse())).toEqual(merged);
    expect(reconcileIncremental(merged, [])).toEqual(merged);
  },
);

test("a winning delete persists across batches until superseded by a newer write", () => {
  const deleted = reconcileIncremental(empty, [batch("a", 2_000, null)]);
  expect(reconcileIncremental(deleted, [batch("b", 1_500, "stale")])).toEqual(
    deleted,
  );
  const restored = reconcileIncremental(deleted, [batch("c", 3_000, "new")]);
  expect(restored.live.map(({ values }) => values)).toEqual([{ value: "new" }]);
  expect(restored.tombstones).toEqual([]);
});

test("rejects a single foreign-tenant batch even with an empty replica", () => {
  const foreign = { ...batch("a", 2_000, "foreign"), tenantId: "elsewhere" };
  expect(() => reconcileIncremental(empty, [foreign])).toThrow(TenancyError);
});
