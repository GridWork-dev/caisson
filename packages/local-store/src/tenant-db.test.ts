// Tenant-isolation tests. A malformed tenant id is rejected BEFORE any open; two tenants resolve to
// distinct files; a cross-tenant query is not expressible (separate connections, separate files).
// In-process, deterministic, no network.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { TenancyError } from "@caisson-sh/kernel";
import { migrateTenantDb, openTenantDb, tenantDbPath } from "./tenant-db.ts";

/** A real NUL char, built so the SOURCE stays clean ASCII (no raw control byte in the file). */
const NUL = String.fromCharCode(0);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "caisson-tenants-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("tenant-db file-per-tenant isolation", () => {
  test.skipIf(
    process.platform !== "darwin" ||
      ![
        "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
        "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
      ].some(existsSync),
  )("opening a tenant first preserves vector extension support", () => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import { LocalStore } from "./store.ts";
      import { openTenantDb } from "./tenant-db.ts";
      openTenantDb(process.argv.at(-1), "tenant").close();
      LocalStore.open({ dim: 3 }).close();
    `,
        root,
      ],
      { cwd: import.meta.dir, stdin: "ignore" },
    );
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
  });

  const badIds: ReadonlyArray<readonly [string, string]> = [
    ["empty", ""],
    ["null byte", `tenant${NUL}id`],
    ["traversal", "../evil"],
    ["nested traversal", "a/../../etc"],
    ["separator", "a/b"],
    ["backslash", "a\\b"],
    ["absolute", "/etc/passwd"],
  ];

  test.each(badIds)(
    "rejects a %s tenant id before any open",
    (_label, badId) => {
      // An invalid id is rejected before probing for a legacy file.
      expect(() => tenantDbPath(root, badId)).toThrow(TenancyError);
      // openTenantDb resolves first, so it throws before mkdir/Database — nothing lands under root.
      expect(() => openTenantDb(root, badId)).toThrow(TenancyError);
      expect(readdirSync(root)).toHaveLength(0);
    },
  );

  test("two tenants resolve to distinct files under the tenant-data root", () => {
    const a = tenantDbPath(root, "tenant-a");
    const b = tenantDbPath(root, "tenant-b");
    expect(a).not.toBe(b);
    expect(a.startsWith(resolve(root) + sep)).toBe(true);
    expect(b.startsWith(resolve(root) + sep)).toBe(true);
  });

  test("a cross-tenant query is not expressible (separate connections, separate files)", () => {
    const a = openTenantDb(root, "tenant-a");
    a.exec("CREATE TABLE secrets (v TEXT)");
    a.exec("INSERT INTO secrets(v) VALUES ('alpha-only')");
    a.close();

    // tenant B opens its OWN file — tenant A's table/rows simply do not exist in this connection.
    const b = openTenantDb(root, "tenant-b");
    expect(() => b.query("SELECT v FROM secrets").all()).toThrow();
    b.close();

    // Distinct files actually landed on disk.
    const files = readdirSync(root).sort();
    expect(files).toEqual(
      ["tenant-a", "tenant-b"]
        .map((id) => basename(tenantDbPath(root, id)))
        .sort(),
    );
  });

  test("case variants stay distinct even under case-insensitive filename comparison", () => {
    const aPath = tenantDbPath(root, "Tenant");
    const bPath = tenantDbPath(root, "tenant");
    expect(aPath.toLowerCase()).not.toBe(bPath.toLowerCase());
    using a = openTenantDb(root, "Tenant");
    a.exec("CREATE TABLE private_records (v TEXT)");
    using b = openTenantDb(root, "tenant");
    expect(() => b.query("SELECT * FROM private_records").all()).toThrow();
  });

  test("a legacy database requires explicit migration and is left in place", () => {
    writeFileSync(join(root, "Tenant.db"), "fixture for an existing database");
    expect(() => tenantDbPath(root, "Tenant")).toThrow(/migration required/);
    expect(() => openTenantDb(root, "Tenant")).toThrow(TenancyError);
    expect(readdirSync(root)).toEqual(["Tenant.db"]);
  });

  test("distinct lone surrogates map to distinct tenant files", () => {
    expect(tenantDbPath(root, "\uD800")).not.toBe(tenantDbPath(root, "\uD801"));
  });

  test("migration checkpoints an unclosed WAL and requires the exact legacy filename", () => {
    const legacy = join(root, "Tenant.db");
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import { Database } from "bun:sqlite";
      const db = new Database(process.argv.at(-1));
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      db.exec("CREATE TABLE notes (message TEXT); INSERT INTO notes VALUES ('from the WAL')");
      process.kill(process.pid, "SIGKILL");
    `,
        legacy,
      ],
      { stdin: "ignore" },
    );
    expect(child.signalCode).toBe("SIGKILL");
    expect(existsSync(`${legacy}-wal`)).toBe(true);
    expect(() => migrateTenantDb(root, "tenant")).toThrow(TenancyError);

    const destination = migrateTenantDb(root, "Tenant");
    expect(existsSync(legacy)).toBe(false);
    expect(migrateTenantDb(root, "Tenant")).toBe(destination);
    using own = openTenantDb(root, "Tenant");
    expect(own.query("SELECT message FROM notes").get()).toEqual({
      message: "from the WAL",
    });
    using other = openTenantDb(root, "tenant");
    expect(() => other.query("SELECT message FROM notes").get()).toThrow(
      /no such table/,
    );
  });

  test("migration never overwrites an unrelated destination and can finish its own interrupted move", () => {
    const destination = tenantDbPath(root, "Tenant");
    openTenantDb(root, "Tenant").close();
    const legacy = join(root, "Tenant.db");
    new Database(legacy).close();
    expect(() => migrateTenantDb(root, "Tenant")).toThrow(/destination/);
    expect(existsSync(legacy)).toBe(true);
    rmSync(destination);

    linkSync(legacy, destination);
    expect(migrateTenantDb(root, "Tenant")).toBe(destination);
    expect(existsSync(legacy)).toBe(false);
  });
});
