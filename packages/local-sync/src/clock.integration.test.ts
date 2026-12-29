import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangesetLog } from "./changeset.ts";
import { compareStamps, stampFromEntry } from "./clock.ts";
import type { Changeset } from "./port.ts";
import { reconcileWithTombstones } from "./tombstone.ts";

const tenant = "tenant";

test("a backward clock step after reopening loses neither the latest edit nor the delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "local-sync-clock-"));
  try {
    const path = join(dir, "sync.sqlite");
    using before = new Database(path);
    const log = ChangesetLog.open(before, tenant, { now: () => 10_000 });
    log.recordUpsert("notes", "edited", { title: "old" });
    log.recordUpsert("notes", "deleted", { title: "remove me" });
    before.close();

    using after = new Database(path);
    const reopened = ChangesetLog.open(after, tenant, { now: () => 9_950 });
    reopened.recordUpsert("notes", "edited", { title: "new" });
    reopened.recordDelete("notes", "deleted");
    const result = reconcileWithTombstones([], [reopened.capture(0)]);
    expect(result.live).toEqual([
      { table: "notes", pk: "edited", values: { title: "new" } },
    ]);
    expect(result.tombstones.map(({ pk }) => pk)).toEqual(["deleted"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first write after upgrade advances from the highest legacy timestamp without rewriting history", () => {
  using db = new Database(":memory:");
  const log = ChangesetLog.open(db, tenant, { now: () => 9_900 });
  const insert = db.prepare(
    "INSERT INTO sync_changelog(tbl, pk, op, payload, updated_at) VALUES ('notes', 'n1', 'upsert', ?, ?)",
  );
  insert.run('{"title":"old"}', 10_000);
  insert.run('{"title":"old but later"}', 9_950);
  const before = log.capture(0);

  log.recordDelete("notes", "n1");
  expect(log.capture(0).entries.slice(0, 2)).toEqual([...before.entries]);
  expect(log.capture(2).entries[0]?.updatedAt).toBe(10_000);
  expect(reconcileWithTombstones([], [log.capture(0)]).live).toEqual([]);
});

test("a rejected future batch leaves the receiver clock free to accept a healthy peer", () => {
  using localDb = new Database(":memory:");
  using peerDb = new Database(":memory:");
  using skewedDb = new Database(":memory:");
  const local = ChangesetLog.open(localDb, tenant, { now: () => 10_000 });
  const healthy = ChangesetLog.open(peerDb, tenant, { now: () => 310_000 });
  let skewedTime = 11_000;
  const skewed = ChangesetLog.open(skewedDb, tenant, { now: () => skewedTime });
  skewed.recordUpsert("notes", "n1", { title: "otherwise acceptable" });
  skewedTime = 10_000_000_000;
  skewed.recordUpsert("notes", "n1", { title: "far future" });

  expect(() => local.integrate(skewed.capture(0))).toThrow(/future/);
  local.recordUpsert("notes", "n1", { title: "still on local time" });
  expect(local.capture(0).entries[0]?.updatedAt).toBe(10_000);

  healthy.recordUpsert("notes", "n1", { title: "within tolerance" });
  const accepted = local.integrate(healthy.capture(0));
  local.integrate(accepted); // replaying a batch does not ratchet the clock
  const reopened = ChangesetLog.open(localDb, tenant, { now: () => 9_000 });
  reopened.recordDelete("notes", "n1");
  const changes = reopened.capture(1);
  expect(changes.entries[0]?.updatedAt).toBe(310_001);
  expect(reconcileWithTombstones([], [changes, accepted]).live).toEqual([]);
});

test("three devices converge after seeded clock steps, edits, deletes and shuffled delivery", () => {
  let seed = 0x5eedc10c;
  function random(max: number): number {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 0x1_0000_0000) * max);
  }

  const devices = Array.from({ length: 3 }, () => {
    const db = new Database(":memory:");
    const clock = { now: 100_000 };
    const log = ChangesetLog.open(db, tenant, { now: () => clock.now });
    return { db, clock, log, inbox: [] as Changeset[] };
  });
  const expected = new Map<
    string,
    { step: number; deleted: boolean; batch: Changeset }
  >();

  try {
    for (let step = 0; step < 300; step++) {
      const device = devices[random(devices.length)]!;
      device.clock.now += random(2001) - 1000;
      const deliveries = devices.flatMap(({ inbox }) => inbox);
      if (deliveries.length > 0 && random(3) === 0) {
        // A delayed batch can arrive more than once, and after newer changes.
        device.inbox.push(
          device.log.integrate(deliveries[random(deliveries.length)]!),
        );
        continue;
      }

      const pk = `note-${random(60)}`;
      const previous = expected.get(pk);
      if (previous?.deleted === true) continue;
      if (
        previous !== undefined &&
        previous.batch.replicaId !== device.log.replicaId
      ) {
        device.inbox.push(device.log.integrate(previous.batch));
      }
      const deleted = previous !== undefined && random(4) === 0;
      const before = device.log.capture(0).until;
      if (deleted) device.log.recordDelete("notes", pk);
      else device.log.recordUpsert("notes", pk, { step });
      const batch = device.log.capture(before);
      device.inbox.push(batch);
      if (previous !== undefined) {
        expect(
          compareStamps(
            stampFromEntry(batch.entries[0]!, batch.replicaId),
            stampFromEntry(
              previous.batch.entries[0]!,
              previous.batch.replicaId,
            ),
          ),
        ).toBeGreaterThan(0);
      }
      expected.set(pk, { step, deleted, batch });
    }

    const complete = devices.map(({ log }) => log.capture(0));
    const live = [...expected.entries()]
      .filter(([, row]) => !row.deleted)
      .map(([pk, row]) => ({ table: "notes", pk, values: { step: row.step } }))
      .sort((a, b) => (a.pk < b.pk ? -1 : 1));
    const deleted = [...expected.entries()]
      .filter(([, row]) => row.deleted)
      .map(([pk]) => pk)
      .sort();
    expect(live.length).toBeGreaterThan(0);
    expect(deleted.length).toBeGreaterThan(0);

    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const [index, device] of devices.entries()) {
      for (const order of orders.slice(index * 2, index * 2 + 2)) {
        for (const origin of order) {
          if (origin !== index)
            device.inbox.push(device.log.integrate(complete[origin]!));
        }
        const result = reconcileWithTombstones([], device.inbox);
        expect(result.live).toEqual(live);
        expect(result.tombstones.map(({ pk }) => pk)).toEqual(deleted);
        // Replay historical batches using only the persisted deletes.
        const replayed = reconcileWithTombstones(
          result.tombstones,
          device.inbox.slice(0, 30),
        );
        expect(replayed.live.some(({ pk }) => deleted.includes(pk))).toBe(
          false,
        );
      }
    }
  } finally {
    for (const { db } of devices) db.close();
  }
});
