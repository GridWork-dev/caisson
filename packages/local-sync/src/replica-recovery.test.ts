import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TenancyError } from "@caisson-sh/kernel";
import {
  ChangesetLog,
  reconcileIncremental,
  reconcileReplicas,
} from "./index.ts";

test("clock recovery repairs only future stamps and gives peers a fresh watermark", () => {
  using senderDb = new Database(":memory:");
  using peerDb = new Database(":memory:");
  let wallTime = 10_000;
  const sender = ChangesetLog.open(senderDb, "tenant", { now: () => wallTime });
  const peer = ChangesetLog.open(peerDb, "tenant", { now: () => 11_000 });
  sender.recordUpsert("docs", "unchanged", { title: "previously synced" });
  const oldBatch = peer.integrate(sender.capture(0));

  wallTime = 10_000_000_000;
  sender.recordUpsert("docs", "kept", { title: "written during clock error" });
  wallTime = 11_000;
  sender.recordDelete("docs", "deleted");
  expect(sender.needsClockRecovery()).toBe(true);
  expect(() => peer.integrate(sender.capture(oldBatch.until))).toThrow(
    /future/,
  );

  const secondHandle = ChangesetLog.open(senderDb, "tenant", {
    now: () => wallTime,
  });
  sender.recoverReplica(() => {});
  expect(sender.needsClockRecovery()).toBe(false);
  const corrected = peer.integrate(sender.capture(0));
  expect(corrected.replicaId).not.toBe(oldBatch.replicaId);
  expect(secondHandle.replicaId).toBe(corrected.replicaId);
  expect(corrected.entries.map(({ updatedAt }) => updatedAt)).toEqual([
    10_000, 11_000, 11_000,
  ]);
  expect(corrected.entries.map(({ seq }) => seq)).toEqual([1, 2, 3]);
  secondHandle.recordUpsert("docs", "next", { title: "after recovery" });
  expect(
    peer.integrate(sender.capture(corrected.until)).entries[0]?.updatedAt,
  ).toBe(11_000);
  expect(reconcileReplicas([corrected])).toHaveLength(2);
});

test("recovery rekeys a restored log even when its clock is healthy", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, "tenant", { now: () => 10_000 });
  log.recordDelete("docs", "doc");
  const old = log.capture(0);
  log.recoverReplica(() => {});
  expect(log.replicaId).not.toBe(old.replicaId);
  expect(log.capture(0).entries).toEqual(old.entries);
});

test("recovery refuses an async replacement callback and rolls back the rotation", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, "tenant", { now: () => 10_000 });
  log.recordDelete("docs", "doc");
  const before = log.capture(0);
  expect(() =>
    Reflect.apply(log.recoverReplica, log, [async () => {}]),
  ).toThrow(/must complete synchronously/);
  expect(log.capture(0)).toEqual(before);
});

test("recovery replaces poisoned merge state before accepting a later peer edit", () => {
  using db = new Database(":memory:");
  using peerDb = new Database(":memory:");
  let now = 9_000_000_000;
  const log = ChangesetLog.open(db, "tenant", { now: () => now });
  const empty = { tenantId: "tenant", live: [], tombstones: [] };
  log.recordUpsert("docs", "note", { title: "future" });
  let state = reconcileIncremental(empty, [log.capture(0)]);
  now = 1000;
  const oldId = log.replicaId;
  expect(() =>
    log.recoverReplica(() => {
      throw new Error("state was not saved");
    }),
  ).toThrow(/state was not saved/);
  expect(log.replicaId).toBe(oldId);
  expect(log.needsClockRecovery()).toBe(true);

  log.recoverReplica((fresh) => {
    state = fresh;
  });
  const peer = ChangesetLog.open(peerDb, "tenant", { now: () => 1100 });
  peer.recordUpsert("docs", "note", { title: "later peer edit" });
  state = reconcileIncremental(state, [log.integrate(peer.capture(0))]);
  expect(state.live.map(({ values }) => values)).toEqual([
    { title: "later peer edit" },
  ]);
});

test("an initialized healthy log opens read-only and while a WAL writer has a lock", () => {
  const root = mkdtempSync(join(tmpdir(), "replica-readonly-"));
  const path = join(root, "log.db");
  try {
    using writer = new Database(path);
    writer.exec("PRAGMA journal_mode=WAL");
    const log = ChangesetLog.open(writer, "tenant");
    log.recordDelete("docs", "note");
    using reader = new Database(path, { readonly: true });
    expect(ChangesetLog.open(reader, "tenant").capture(0)).toEqual(
      log.capture(0),
    );
    using other = new Database(path);
    writer.exec("BEGIN IMMEDIATE");
    try {
      expect(ChangesetLog.open(other, "tenant").replicaId).toBe(log.replicaId);
    } finally {
      writer.exec("ROLLBACK");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrate allows an exact echo but rejects divergent entries under its own id", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, "tenant", { now: () => 10_000 });
  log.recordUpsert("docs", "doc", { title: "local" });
  const original = log.capture(0);
  expect(log.integrate(original)).toEqual(original);
  for (const entry of original.entries) {
    expect(() =>
      log.integrate({
        ...original,
        entries: [{ ...entry, values: { title: "clone" } }],
      }),
    ).toThrow(/replica identity/);
    expect(() =>
      log.integrate({
        ...original,
        until: 2,
        entries: [{ ...entry, seq: 2 }],
      }),
    ).toThrow(/replica identity/);
  }
  expect(log.capture(0)).toEqual(original);
});

test("integrate checks the tenant before an empty batch can be accepted", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, "tenant", { now: () => 10_000 });
  expect(() =>
    log.integrate({
      ...log.capture(0),
      tenantId: "foreign",
    }),
  ).toThrow(TenancyError);
});

test("opening lifts a persisted floor after an older writer wrote a newer timestamp", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, "tenant", { now: () => 10_000 });
  log.recordUpsert("docs", "doc", { title: "first" });
  db.exec(`INSERT INTO sync_changelog(tbl, pk, op, payload, updated_at)
    VALUES ('docs', 'doc', 'upsert', '{"title":"legacy writer"}', 15000)`);
  const reopened = ChangesetLog.open(db, "tenant", { now: () => 9_000 });
  reopened.recordDelete("docs", "doc");
  expect(reconcileReplicas([reopened.capture(0)])).toEqual([]);
});
