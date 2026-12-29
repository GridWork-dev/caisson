// Fake-Pool proofs for the canonical node-postgres Transactor (C05): BEGIN/COMMIT ordering,
// best-effort ROLLBACK with the ORIGINAL error winning, and exactly-once release on every path.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { createPgTransactor } from "./node-pg.ts";
import type { TenantExecutor } from "./rls.ts";

function fakePool(
  opts: {
    failOn?: string;
    rollbackThrows?: boolean;
    commandFor?: Record<string, string>;
  } = {},
): {
  pool: Pool;
  client: EventEmitter;
  log: string[];
  releases: boolean[];
} {
  const log: string[] = [];
  const releases: boolean[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string, _params?: unknown[]) {
      log.push(sql);
      if (opts.rollbackThrows === true && sql === "ROLLBACK") {
        throw new Error("rollback-connection-dead");
      }
      if (opts.failOn !== undefined && sql === opts.failOn) {
        throw new Error(`boom:${sql}`);
      }
      return { rows: [{ ok: 1 }], command: opts.commandFor?.[sql] ?? sql };
    },
    release(destroy = false) {
      releases.push(destroy);
    },
  });
  const pool = {
    async connect() {
      return client;
    },
  } as unknown as Pool;
  return { pool, client, log, releases };
}

describe("createPgTransactor", () => {
  test("commit path: BEGIN → work → COMMIT in order, released exactly once, result returned", async () => {
    const { pool, log, releases } = fakePool();
    const tx = createPgTransactor(pool);
    const out = await tx.transaction(async (t) => {
      await t.exec("SELECT set_config('app.tenant_id', 'a', true)");
      const res = await t.query<{ ok: number }>("SELECT 1");
      return res.rows[0]?.ok;
    });
    expect(out).toBe(1);
    expect(log).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', 'a', true)",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(releases).toEqual([false]);
  });

  test("a throw inside fn rolls back, propagates the original error, releases exactly once", async () => {
    const { pool, log, releases } = fakePool({ failOn: "SELECT 1" });
    const tx = createPgTransactor(pool);
    await expect(
      tx.transaction(async (t) => t.query("SELECT 1")),
    ).rejects.toThrow("boom:SELECT 1");
    expect(log).toEqual(["BEGIN", "SELECT 1", "ROLLBACK"]);
    expect(releases).toEqual([false]);
  });

  test.each(["SELECT 1", "COMMIT"])(
    "discards the client when ROLLBACK fails after %s and preserves the original error",
    async (failOn) => {
      const { pool, log, releases } = fakePool({
        failOn,
        rollbackThrows: true,
      });
      const tx = createPgTransactor(pool);
      await expect(
        tx.transaction(async (t) => t.query("SELECT 1")),
      ).rejects.toThrow(`boom:${failOn}`);
      expect(log.at(-1)).toBe("ROLLBACK");
      expect(releases).toEqual([true]);
    },
  );

  test("a COMMIT failure propagates and still attempts the best-effort ROLLBACK", async () => {
    const { pool, log, releases } = fakePool({ failOn: "COMMIT" });
    const tx = createPgTransactor(pool);
    await expect(tx.transaction(async () => "done")).rejects.toThrow(
      "boom:COMMIT",
    );
    expect(log).toEqual(["BEGIN", "COMMIT", "ROLLBACK"]);
    expect(releases).toEqual([false]);
  });

  test.each(["commit", "rollback"])(
    "a query sent after the callback settled is refused (%s) and never reaches the client",
    async (end) => {
      const { pool, log } = fakePool();
      const tx = createPgTransactor(pool);
      let kept: TenantExecutor | undefined;
      const run = tx.transaction(async (t) => {
        kept = t;
        if (end === "rollback") throw new Error("validation failed");
      });
      if (end === "commit") await run;
      else await expect(run).rejects.toThrow("validation failed");
      const sent = [...log];
      await expect(kept?.query("UPDATE document SET x = 1")).rejects.toThrow(
        "the transaction has ended",
      );
      await expect(kept?.exec("UPDATE document SET x = 1")).rejects.toThrow(
        "the transaction has ended",
      );
      expect(log).toEqual(sent);
    },
  );

  test("a query sent while COMMIT is on its way is refused", async () => {
    let kept: TenantExecutor | undefined;
    let late: Promise<unknown> | undefined;
    const log: string[] = [];
    const client = Object.assign(new EventEmitter(), {
      async query(sql: string) {
        log.push(sql);
        if (sql === "COMMIT") late = kept?.query("SELECT 'late'");
        return { rows: [], command: sql };
      },
      release() {},
    });
    const pool = {
      connect: async () => client,
    } as unknown as Pool;
    await createPgTransactor(pool).transaction(async (t) => {
      kept = t;
    });
    await expect(late).rejects.toThrow("the transaction has ended");
    expect(log).toEqual(["BEGIN", "COMMIT"]);
  });

  test("a COMMIT that Postgres answers with ROLLBACK is an error, not a success", async () => {
    // What Postgres does when the callback caught the error of a failed query.
    const { pool, releases } = fakePool({
      failOn: "INSERT INTO optional_log VALUES (1)",
      commandFor: { COMMIT: "ROLLBACK" },
    });
    await expect(
      createPgTransactor(pool).transaction(async (t) => {
        await t.query("INSERT INTO orders VALUES (1)");
        await t
          .query("INSERT INTO optional_log VALUES (1)")
          .catch(() => undefined);
        return "saved";
      }),
    ).rejects.toThrow("the transaction was rolled back");
    expect(releases).toEqual([false]);
  });

  test("a connection that drops between two queries is discarded and does not end the process", async () => {
    const { pool, client, releases } = fakePool();
    const tx = createPgTransactor(pool);
    await tx.transaction(async (t) => {
      await t.query("SELECT 1");
      // An EventEmitter throws when "error" has no listener; in a real client that ends the process.
      client.emit("error", new Error("terminating connection"));
    });
    expect(releases).toEqual([true]);
    // The broken socket can report a second error after the release.
    client.emit("error", new Error("read ECONNRESET"));
  });

  test("a healthy client goes back to the pool without a listener left on it", async () => {
    const { pool, client, releases } = fakePool();
    const tx = createPgTransactor(pool);
    await tx.transaction(async () => "done");
    await expect(
      tx.transaction(async () => {
        throw new Error("validation failed");
      }),
    ).rejects.toThrow("validation failed");
    expect(releases).toEqual([false, false]);
    expect(client.listenerCount("error")).toBe(0);
  });
});
