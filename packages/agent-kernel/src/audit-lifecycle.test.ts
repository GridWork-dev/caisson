import { describe, expect, test } from "bun:test";
import { ValidationError } from "@caisson-sh/kernel";
import type { AuditChainEntry } from "@caisson-sh/kernel";
import {
  AuditedLifecycle,
  type AuditLifecycleSnapshot,
  InMemoryAuditLifecycleStore,
} from "./audit-lifecycle.ts";
import { deny, mutate } from "./governance.ts";
import type { Act } from "./lifecycle.ts";

// A deterministic clock so recorded payloads (and thus chain hashes) are reproducible.
const CLOCK = () => "2026-06-27T00:00:00.000Z";

/** A legal full lifecycle path as consecutive edges: spec→plan→…→ship. */
const PATH: readonly (readonly [Act, Act])[] = [
  ["spec", "plan"],
  ["plan", "execute"],
  ["execute", "verify"],
  ["verify", "sweep"],
  ["sweep", "ship"],
];

/** Drive `lc` over the full legal path; returns the engine for chaining assertions. */
async function recordPath(lc: AuditedLifecycle): Promise<void> {
  for (const [from, to] of PATH) await lc.record(from, to);
}

describe("opt-in mode — the audited upgrade is off by default", () => {
  test("unaudited records nothing but still FSM-validates the edge", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, now: CLOCK });
    expect(lc.audited).toBe(false);

    const outcome = await lc.record("spec", "plan");
    expect(outcome).toEqual({ recorded: false });

    const snap = await lc.snapshot();
    expect(snap.entries).toEqual([]);
    expect(snap.anchor).toBeNull();
    // Nothing recorded → the chain verifies vacuously.
    expect(await lc.verify()).toEqual({ valid: true, brokenAt: null });
    expect(await lc.currentVersion()).toBeNull();
  });

  test("unaudited still rejects an illegal FSM edge (flag-never-guess)", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, now: CLOCK });
    expect(lc.record("spec", "execute")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe("audited mode — records each governed transition into chain + versioning", () => {
  test("a full legal path chains, anchors, and verifies against its anchor", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });

    await recordPath(lc);
    const snap = await lc.snapshot();

    expect(snap.entries).toHaveLength(PATH.length);
    expect(snap.anchor).not.toBeNull();
    expect(snap.anchor?.length).toBe(PATH.length);
    // Genesis has a null prevHash; every later entry binds its predecessor's hash.
    expect(snap.entries[0]?.prevHash).toBeNull();
    for (let i = 1; i < snap.entries.length; i++) {
      expect(snap.entries[i]?.prevHash).toBe(snap.entries[i - 1]?.hash ?? null);
    }
    // The append-only version lineage is keyed on entry hashes (id = hash, supersedesId = prevHash).
    expect(snap.versions.map((v) => v.id)).toEqual(
      snap.entries.map((e) => e.hash),
    );
    const tip = snap.entries[snap.entries.length - 1] as AuditChainEntry;
    expect((await lc.currentVersion())?.id).toBe(tip.hash);

    // The pristine chain verifies, with and without the trusted anchor.
    expect(await lc.verify()).toEqual({ valid: true, brokenAt: null });
    expect(await lc.verify(snap.anchor ?? undefined)).toEqual({
      valid: true,
      brokenAt: null,
    });
  });

  test("concurrent recorders on the same store preserve both audit entries", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const first = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    const second = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    const [a, b] = await Promise.all([
      first.record("spec", "plan"),
      second.record("plan", "execute"),
    ]);
    expect(a.recorded).toBe(true);
    expect(b.recorded).toBe(true);
    const snapshot = await first.snapshot();
    expect(snapshot.entries.map((entry) => entry.seq)).toEqual([0, 1]);
    expect(snapshot.versions).toHaveLength(2);
    expect(snapshot.anchor?.length).toBe(2);
    expect(await second.verify()).toEqual({ valid: true, brokenAt: null });
  });

  test("independent store adapters cannot overwrite one another's committed transition", async () => {
    const persisted = new InMemoryAuditLifecycleStore();
    const adapter = () => ({
      read: () => persisted.read(),
      compareAndSwap: persisted.compareAndSwap.bind(persisted),
    });
    const a = new AuditedLifecycle({
      store: adapter(),
      audited: true,
      now: CLOCK,
    });
    const b = new AuditedLifecycle({
      store: adapter(),
      audited: true,
      now: CLOCK,
    });
    const outcomes = await Promise.allSettled([
      a.record("spec", "plan"),
      b.record("spec", "plan", mutate({ note: "second writer" })),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(persisted.read().entries).toHaveLength(1);
    expect((await a.verify()).valid).toBe(true);
  });

  test("a failed append does not block subsequent writes on the same store", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const writer = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    const [invalid, valid] = await Promise.allSettled([
      writer.record("eval", "ship"),
      writer.record("spec", "plan"),
    ]);
    expect(invalid.status).toBe("rejected");
    expect(valid.status).toBe("fulfilled");
    expect(store.read().entries).toHaveLength(1);
  });

  test("a completed run can be followed by a new run in the same history", async () => {
    const writer = new AuditedLifecycle({
      store: new InMemoryAuditLifecycleStore(),
      audited: true,
      now: CLOCK,
    });
    await recordPath(writer);
    const first = await writer.snapshot();
    await writer.record("spec", "plan");
    const second = await writer.snapshot();
    expect(second.entries.slice(0, -1)).toEqual([...first.entries]);
    expect(second.entries.at(-1)?.prevHash).toBe(first.anchor?.tipHash);
    expect((await writer.verify()).valid).toBe(true);
  });

  test("the audit run starts at spec and only records edges from its latest act", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lifecycle = new AuditedLifecycle({
      store,
      audited: true,
      now: CLOCK,
    });
    await expect(lifecycle.record("eval", "ship")).rejects.toThrow(
      "expected spec",
    );
    await lifecycle.record("spec", "plan");
    await expect(lifecycle.record("spec", "plan")).rejects.toThrow(
      "expected plan",
    );
    await lifecycle.record("plan", "execute");
    expect((await lifecycle.snapshot()).entries).toHaveLength(2);
  });

  test("a recorded outcome carries the entry, version, and re-minted anchor", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });

    const first = await lc.record("spec", "plan", mutate({ note: "policy" }));
    expect(first.recorded).toBe(true);
    if (first.recorded) {
      expect(first.entry.seq).toBe(0);
      expect(first.entry.prevHash).toBeNull();
      expect(first.version.id).toBe(first.entry.hash);
      expect(first.version.supersedesId).toBeNull();
      expect(first.anchor.length).toBe(1);
      // The mutate decision is recorded; no reason/context value leaks into the payload.
      expect(first.entry.payload).toEqual({
        from: "spec",
        to: "plan",
        decision: "mutate",
        at: CLOCK(),
      });
    }
  });

  test("fail-closed: a vetoed (deny) transition is never recorded", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    expect(lc.record("spec", "plan", deny("blocked"))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await lc.snapshot()).entries).toEqual([]);
  });

  test("an illegal edge throws and persists nothing", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await lc.record("spec", "plan");
    expect(lc.record("plan", "ship")).rejects.toBeInstanceOf(ValidationError);
    expect((await lc.snapshot()).entries).toHaveLength(1);
  });
});

describe("the moat — a tampered transition fails verifyChain against the anchor", () => {
  test("interior tamper is caught (anchor not even required)", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await recordPath(lc);
    const snap = await lc.snapshot();

    // Forge the payload of an interior entry, leaving its (now-stale) hash in place.
    const tampered = snap.entries.map((e, i) =>
      i === 2 ? { ...e, payload: { ...(e.payload as object), to: "ship" } } : e,
    ) as AuditChainEntry[];
    store.compareAndSwap(store.read().anchor?.tipHash ?? null, {
      entries: tampered,
      versions: snap.versions,
      anchor: snap.anchor,
    });

    expect(await lc.verify()).toEqual({ valid: false, brokenAt: 2 });
    expect(await lc.verify(snap.anchor ?? undefined)).toEqual({
      valid: false,
      brokenAt: 2,
    });
  });

  test("tail truncation is caught ONLY against the WORM-held anchor", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await recordPath(lc);
    const wormAnchor = (await lc.snapshot()).anchor; // held outside the chain (WORM)
    expect(wormAnchor).not.toBeNull();

    // An attacker drops the last entry AND re-mints a fresh, self-consistent anchor over the stub.
    const truncated = (await lc.snapshot()).entries.slice(
      0,
      -1,
    ) as AuditChainEntry[];
    const truncatedVersions = (await lc.snapshot()).versions.slice(0, -1);
    const lc2 = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    // Re-mint the attacker's anchor by re-driving a fresh chain of the same prefix.
    const reAnchorStore = new InMemoryAuditLifecycleStore();
    const reAnchorLc = new AuditedLifecycle({
      store: reAnchorStore,
      audited: true,
      now: CLOCK,
    });
    for (const [from, to] of PATH.slice(0, -1))
      await reAnchorLc.record(from, to);
    const attackerAnchor = (await reAnchorLc.snapshot()).anchor;
    store.compareAndSwap(store.read().anchor?.tipHash ?? null, {
      entries: truncated,
      versions: truncatedVersions,
      anchor: attackerAnchor,
    });

    // Internal consistency alone MISSES truncation — the re-minted chain verifies clean…
    expect(await lc2.verify()).toEqual({ valid: true, brokenAt: null });
    // …but the WORM-held anchor's committed length catches the dropped tail.
    const verdict = await lc2.verify(wormAnchor ?? undefined);
    expect(verdict.valid).toBe(false);
  });

  test("record refuses an incomplete stored history without replacing its anchor", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await recordPath(lc);
    const saved = store.read();
    const anchor = saved.anchor;
    if (anchor === null) throw new Error("missing fixture anchor");
    const incomplete = {
      entries: saved.entries.slice(0, -1),
      versions: saved.versions.slice(0, -1),
      anchor,
    };
    expect(store.compareAndSwap(anchor.tipHash, incomplete)).toBe(true);

    expect((await lc.verify()).valid).toBe(false);
    await expect(lc.record("sweep", "eval")).rejects.toThrow(
      "Audit lifecycle history does not match its anchor",
    );
    expect(store.read()).toBe(incomplete);
    expect((await lc.verify()).valid).toBe(false);
  });

  test.each([null, undefined])(
    "a nonempty stored history rejects an absent anchor (%s)",
    async (anchor) => {
      const store = new InMemoryAuditLifecycleStore();
      const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
      await lc.record("spec", "plan");
      const saved = store.read();
      expect(
        store.compareAndSwap(saved.anchor?.tipHash ?? null, {
          ...saved,
          anchor,
        } as AuditLifecycleSnapshot),
      ).toBe(true);
      expect((await lc.verify()).valid).toBe(false);
      await expect(lc.record("plan", "execute")).rejects.toThrow(
        "Audit lifecycle history does not match its anchor",
      );
    },
  );

  test("an independently retained checkpoint prevents appending after a backup restore", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const writer = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await writer.record("spec", "plan");
    const backup = store.read();
    const committed = await writer.record("plan", "execute");
    if (!committed.recorded) throw new Error("missing checkpoint");
    expect(store.compareAndSwap(committed.anchor.tipHash, backup)).toBe(true);
    const resumed = new AuditedLifecycle({ store, audited: true, now: CLOCK });

    // The backup is internally consistent. A caller-pinned checkpoint is what makes it stale.
    expect((await resumed.verify()).valid).toBe(true);
    await expect(
      resumed.record("plan", "execute", undefined, committed.anchor),
    ).rejects.toThrow("independently retained anchor");
    expect(store.read()).toBe(backup);

    expect(
      store.compareAndSwap(backup.anchor?.tipHash ?? null, {
        ...backup,
        entries: [...backup.entries, committed.entry],
        versions: [...backup.versions, committed.version],
        anchor: committed.anchor,
      }),
    ).toBe(true);
    await expect(
      resumed.record("execute", "verify", undefined, committed.anchor),
    ).resolves.toMatchObject({ recorded: true });
  });

  test("wholesale rewrite is caught against the WORM-held anchor", async () => {
    const store = new InMemoryAuditLifecycleStore();
    const lc = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    await recordPath(lc);
    const wormAnchor = (await lc.snapshot()).anchor; // genuine, WORM-held

    // Forge a fresh self-consistent chain of the SAME length over a different legal path.
    const forgedStore = new InMemoryAuditLifecycleStore();
    const forgedLc = new AuditedLifecycle({
      store: forgedStore,
      audited: true,
      now: () => "2099-01-01T00:00:00.000Z",
    });
    await recordPath(forgedLc);
    const forged = await forgedLc.snapshot();
    store.compareAndSwap(wormAnchor?.tipHash ?? null, forged); // graft the forged chain + its own re-minted anchor over the real store

    const lc2 = new AuditedLifecycle({ store, audited: true, now: CLOCK });
    // The forged chain is internally consistent and verifies against its OWN anchor…
    expect(await lc2.verify()).toEqual({ valid: true, brokenAt: null });
    // …but against the genuine WORM-held anchor the tip-hash mismatch is caught.
    const verdict = await lc2.verify(wormAnchor ?? undefined);
    expect(verdict.valid).toBe(false);
  });
});
