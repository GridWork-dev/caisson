import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateTenantDb } from "./tenant-db.ts";
import { selectSqlite } from "./store.ts";

async function withLegacy(
  run: (root: string, legacy: string) => void | Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tenant-migrate-"));
  const legacy = join(root, "Tenant.db");
  try {
    selectSqlite();
    using db = new Database(legacy);
    db.exec("CREATE TABLE notes (v TEXT); INSERT INTO notes VALUES ('kept')");
    db.close();
    await run(root, legacy);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("migration refuses an idle legacy WAL connection and its next write is preserved", () =>
  withLegacy(async (root, legacy) => {
    const old = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { Database } from "bun:sqlite";
      using db = new Database(process.argv.at(-1));
      db.exec("PRAGMA journal_mode=WAL; SELECT * FROM notes");
      process.stdout.write("ready");
      await Bun.stdin.text();
      db.exec("INSERT INTO notes VALUES ('late write')");
    `,
        legacy,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    const output = old.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await output.read()).value)).toBe(
        "ready",
      );
      expect(() => migrateTenantDb(root, "Tenant")).toThrow(/locked|busy/i);
      expect(existsSync(legacy)).toBe(true);
      old.stdin.end();
      expect(await old.exited).toBe(0);
    } finally {
      output.releaseLock();
      if (old.exitCode === null) old.kill();
      await old.exited;
    }
    using db = new Database(migrateTenantDb(root, "Tenant"), {
      readonly: true,
    });
    expect(db.query("SELECT v FROM notes ORDER BY rowid").all()).toEqual([
      { v: "kept" },
      { v: "late write" },
    ]);
  }));

test("migration recovers a rollback journal after a writer is killed", () =>
  withLegacy((root, legacy) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import { Database } from "bun:sqlite";
      const db = new Database(process.argv.at(-1));
      db.exec("PRAGMA cache_size=2; BEGIN; DELETE FROM notes");
      process.kill(process.pid, "SIGKILL");
    `,
        legacy,
      ],
      { stdin: "ignore" },
    );
    expect(child.signalCode).toBe("SIGKILL");
    expect(existsSync(legacy + "-journal")).toBe(true);
    using db = new Database(migrateTenantDb(root, "Tenant"), {
      readonly: true,
    });
    expect(db.query("SELECT v FROM notes").all()).toEqual([{ v: "kept" }]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
  }));

test.skipIf(process.platform === "win32")(
  "migration refuses an alias to another tenant's file",
  () =>
    withLegacy((root, legacy) => {
      const alias = join(root, "Other.db");
      symlinkSync(legacy, alias);
      expect(() => migrateTenantDb(root, "Other")).toThrow();
      rmSync(alias);
      linkSync(legacy, alias);
      expect(() => migrateTenantDb(root, "Other")).toThrow();
      expect(existsSync(alias)).toBe(true);
      expect(existsSync(legacy)).toBe(true);
    }),
);

test.each([
  "checkpoint",
  "journal-mode",
  "journal-recovery",
  "lock",
  "link",
  "unlink",
])("migration can be retried after SIGKILL at %s", (phase) =>
  withLegacy((root, legacy) => {
    // Keep WAL mode on the legacy database when migration begins.
    using old = new Database(legacy);
    old.exec("PRAGMA journal_mode=WAL");
    old.close();
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      import { Database } from "bun:sqlite";
      const [, rootArg, phase] = process.argv.slice(-3);
      function killAt(at) {
        if (phase === at) process.kill(process.pid, "SIGKILL");
      }
      const realQuery = Database.prototype.query;
      Database.prototype.query = function(sql) {
        const statement = realQuery.call(this, sql);
        if (sql === "PRAGMA wal_checkpoint(TRUNCATE)") {
          const get = statement.get.bind(statement);
          statement.get = () => { const result = get(); killAt("checkpoint"); return result; };
        }
        return statement;
      };
      const realExec = Database.prototype.exec;
      Database.prototype.exec = function(sql) {
        const result = realExec.call(this, sql);
        if (sql === "PRAGMA journal_mode=DELETE") killAt("journal-mode");
        if (sql.startsWith("PRAGMA user_version = ")) killAt("journal-recovery");
        if (sql === "BEGIN EXCLUSIVE") killAt("lock");
        return result;
      };
      const actual = { ...fs };
      mock.module("node:fs", () => ({
        ...actual,
        linkSync(...args) { actual.linkSync(...args); killAt("link"); },
        unlinkSync(...args) { actual.unlinkSync(...args); killAt("unlink"); },
      }));
      const { migrateTenantDb } = await import("./tenant-db.ts");
      migrateTenantDb(rootArg, "Tenant");
    `,
        "fixture",
        root,
        phase,
      ],
      { cwd: import.meta.dir, stdin: "ignore" },
    );
    expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
    const destination = migrateTenantDb(root, "Tenant");
    expect(existsSync(legacy)).toBe(false);
    using db = new Database(destination, { readonly: true });
    expect(db.query("SELECT v FROM notes").all()).toEqual([{ v: "kept" }]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
  }),
);
