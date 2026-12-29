import { expect, test } from "bun:test";
import type { MergedMigration } from "@caisson-sh/kernel";
import type { Pool } from "pg";
import { pgMigrationApplier } from "./pg-applier.ts";

const migration: MergedMigration = {
  seq: 1,
  filename: "0001_example.sql",
  sql: "CREATE TABLE example (id int)",
  sourcePackage: "example",
  sourceName: "0001_example.sql",
  checksum: "fixture",
};

test.each([
  { failOn: migration.sql, rollbackFails: false },
  { failOn: migration.sql, rollbackFails: true },
  { failOn: "COMMIT", rollbackFails: true },
])(
  "rollback and release after $failOn fails (rollback fails: $rollbackFails)",
  async ({ failOn, rollbackFails }) => {
    const original = new Error("migration failed");
    const releases: boolean[] = [];
    const queries: string[] = [];
    const client = {
      async query(sql: string) {
        queries.push(sql);
        if (sql === failOn) throw original;
        if (sql === "ROLLBACK" && rollbackFails)
          throw new Error("rollback failed");
      },
      release(destroy = false) {
        releases.push(destroy);
      },
    };
    const pool = {
      async query() {},
      async connect() {
        return client;
      },
    } as unknown as Pool;

    await expect(pgMigrationApplier(pool).apply(migration)).rejects.toBe(
      original,
    );
    expect(queries.at(-1)).toBe("ROLLBACK");
    expect(releases).toEqual([rollbackFails]);
  },
);
