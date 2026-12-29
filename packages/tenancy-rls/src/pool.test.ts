import { describe, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { ConfigError } from "@caisson-sh/kernel";
import { createPgTransactor } from "./node-pg.ts";
import {
  createPgPool,
  type CreatePgPoolOptions,
  type PgPoolPurpose,
} from "./pool.ts";

function optionsFor(purpose: PgPoolPurpose): Record<string, unknown> {
  const pool = createPgPool(`postgres://user:${"pass"}@example.test:5432/db`, {
    purpose,
  });
  expect(pool.totalCount).toBe(0);
  expect(pool.listenerCount("error")).toBe(1);
  const options = pool.options as unknown as Record<string, unknown>;
  void pool.end();
  return options;
}

describe("createPgPool", () => {
  test("applies the bounded Cloud Run runtime envelope", () => {
    expect(optionsFor("runtime")).toMatchObject({
      max: 2,
      min: 0,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 4_000,
      statement_timeout: 25_000,
      query_timeout: 28_000,
      idle_in_transaction_session_timeout: 25_000,
    });
  });

  test("caps direct migration jobs at one connection", () => {
    expect(optionsFor("migration")).toMatchObject({
      max: 1,
      min: 0,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 300_000,
      query_timeout: 310_000,
      idle_in_transaction_session_timeout: 60_000,
    });
  });

  test("rejects an empty connection string before constructing a pool", () => {
    expect(() => createPgPool("   ")).toThrow(ConfigError);
  });

  /** The first packet that a server gets from the pool, as text. */
  async function startupPacket(options: CreatePgPoolOptions): Promise<string> {
    const received = Promise.withResolvers<string>();
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (data) => {
        received.resolve(data.toString("latin1"));
        socket.destroy();
      });
    });
    await new Promise<void>((ready) => {
      server.listen(0, "127.0.0.1", ready);
    });
    const { port } = server.address() as AddressInfo;
    const pool = createPgPool(
      `postgres://user:pass@127.0.0.1:${String(port)}/db`,
      options,
    );
    try {
      await expect(pool.connect()).rejects.toThrow();
      return await received.promise;
    } finally {
      await pool.end();
      server.close();
    }
  }

  test("asks PgBouncer for no timeout when it connects, because it would refuse", async () => {
    expect(await startupPacket({})).toContain("statement_timeout");
    const pooled = await startupPacket({ pooled: true });
    expect(pooled).toContain("user");
    expect(pooled).not.toContain("_timeout");
  });

  test("knows the pooled address of Neon", () => {
    const limits = (
      host: string,
      options?: CreatePgPoolOptions,
      login = "user:pass@",
    ): unknown => {
      const pool = createPgPool(`postgres://${login}${host}/db`, options);
      void pool.end();
      return (pool.options as unknown as Record<string, unknown>)
        .statement_timeout;
    };
    const pooled = "ep-x-1-pooler.us-east-2.aws.neon.tech";
    expect(limits(pooled)).toBeUndefined();
    expect(limits(`${pooled}:5432`)).toBeUndefined();
    expect(limits(pooled.toUpperCase())).toBeUndefined();
    // The login can come from PGUSER and PGPASSWORD.
    expect(limits(pooled, {}, "")).toBeUndefined();
    expect(limits(pooled, { pooled: false })).toBe(25_000);
    expect(limits("ep-x-1-pooler.evil-neon.tech")).toBe(25_000);
    expect(
      limits("db.example.com", {}, `u:p-pooler.neon.tech%40${pooled}@`),
    ).toBe(25_000);
    expect(limits("ep-x-1.us-east-2.aws.neon.tech")).toBe(25_000);
    expect(limits("db-pooler.example.com")).toBe(25_000);
  });

  test("a pooled transaction starts with the same limits", async () => {
    const pool = createPgPool(`postgres://user:${"pass"}@example.test/db`, {
      pooled: true,
    });
    const sent: string[] = [];
    pool.connect = (() =>
      Promise.resolve({
        query: (sql: string) => {
          sent.push(sql);
          return Promise.resolve({ rows: [], command: sql });
        },
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
      })) as unknown as typeof pool.connect;
    await createPgTransactor(pool).transaction(async () => undefined);
    expect(sent).toEqual([
      "BEGIN; SET LOCAL statement_timeout = 25000; SET LOCAL idle_in_transaction_session_timeout = 25000",
      "COMMIT",
    ]);
    await pool.end();
  });
});
