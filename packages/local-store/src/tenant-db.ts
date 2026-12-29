// src/tenant-db.ts — the local/SQLite tenant-isolation floor. The local tier has NO RLS, so the
// fail-closed `WHERE` floor does not exist there; isolation is instead PHYSICAL — ONE SQLite DB
// file per tenant, and the resolved file path IS the boundary. A connection opens exactly one
// tenant's file, so a cross-tenant query is not even expressible.
//
// The `tenant_id → path` mapping is a TRUSTED server-side seam: `tenantId` is derived from an
// AUTHENTICATED context, never raw user input. The resolver still guards fail-closed — a malformed
// id is a boundary breach, not a lookup miss — by rejecting `..` / null-byte / absolute / separator
// ids. The new basename is a digest of the exact id, and migration checks the exact legacy
// directory entry before opening or moving anything.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { TenancyError } from "@caisson-sh/kernel";
import { selectSqlite } from "./store.ts";

/** Fail-closed denial: a category reason only — NEVER the raw id (which could leak a tenant id). */
function deny(reason: string): never {
  // TenancyError is the canonical fail-closed boundary (404 / not_found) — the local-tier mirror of
  // an RLS denial. We do not reveal that the id was malformed vs unknown.
  throw new TenancyError("tenant database resolution denied", { reason });
}

function tenantPaths(root: string, tenantId: string) {
  if (tenantId.length === 0) deny("empty");
  if (tenantId.includes("\0")) deny("null-byte");
  if (tenantId.includes("..")) deny("traversal");
  if (tenantId.includes("/") || tenantId.includes("\\")) deny("separator");
  if (isAbsolute(tenantId)) deny("absolute");

  const directory = resolve(root);
  const legacyName = `${tenantId}.db`;
  // The distinct suffix keeps the new path outside the legacy filename namespace.
  const id = createHash("sha256").update(tenantId, "utf16le").digest("hex");
  return {
    directory,
    legacyName,
    legacy: join(directory, legacyName),
    destination: join(directory, `tenant-${id}.sqlite3`),
  };
}

function statFile(path: string) {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    deny("tenant-path-check-failed");
  }
}

/** Resolve a tenant database, refusing a legacy file until the owner migrates it offline. */
export function tenantDbPath(root: string, tenantId: string): string {
  const { legacy, destination } = tenantPaths(root, tenantId);
  if (statFile(legacy) !== undefined) {
    throw new TenancyError(
      "tenant database migration required; use migrateTenantDb offline",
      {
        reason: "legacy-database",
      },
    );
  }
  const file = statFile(destination);
  if (file !== undefined && (!file.isFile() || file.nlink !== 1n))
    deny("unsafe-tenant-file");
  return destination;
}

/**
 * Move a verified legacy database to the new case-safe name. Stop old processes and back up
 * the database and its sidecars first. A case-insensitive alias does not establish ownership.
 * The migrated database uses DELETE journaling. Enable WAL on the new path after migration if
 * needed. Keeping this mode across retries prevents writes through an old WAL filename.
 */
export function migrateTenantDb(root: string, tenantId: string): string {
  const { directory, legacyName, legacy, destination } = tenantPaths(
    root,
    tenantId,
  );
  const source = statFile(legacy);
  const target = statFile(destination);
  if (source === undefined) {
    if (target === undefined) deny("legacy-database-missing");
    return tenantDbPath(root, tenantId);
  }
  if (!readdirSync(directory).includes(legacyName) || !source.isFile())
    deny("legacy-name-mismatch");

  // The same inode at both paths is a retry after the link succeeded but unlink did not.
  const resume =
    target !== undefined &&
    target.isFile() &&
    target.dev === source.dev &&
    target.ino === source.ino &&
    source.nlink === 2n;
  if (target !== undefined && !resume) {
    throw new TenancyError("tenant migration destination already exists", {
      reason: "destination-exists",
    });
  }
  if (!resume && source.nlink !== 1n) deny("legacy-file-has-other-links");

  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = statFile(legacy + suffix);
    if (sidecar !== undefined && (!sidecar.isFile() || sidecar.nlink !== 1n))
      deny("unsafe-legacy-sidecar");
  }
  selectSqlite();
  const db = new Database(legacy, { create: false, readwrite: true });
  try {
    const state = db
      .query<{ busy: number; log: number; checkpointed: number }, []>(
        "PRAGMA wal_checkpoint(TRUNCATE)",
      )
      .get();
    if (
      state === null ||
      state.busy !== 0 ||
      state.log !== state.checkpointed
    ) {
      throw new TenancyError(
        "tenant database checkpoint incomplete; stop every writer before migrating",
        {
          reason: "legacy-checkpoint-incomplete",
        },
      );
    }
    // A checkpoint can succeed with an idle WAL connection that could later write through
    // the legacy filename. Leaving WAL requires exclusive access and refuses that case.
    db.exec("PRAGMA journal_mode=DELETE");
    if (
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
        ?.journal_mode !== "delete"
    ) {
      deny("legacy-journal-mode-not-delete");
    }
    // Force SQLite to recover a hot rollback journal before checking the sidecars.
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    if (version === undefined || !Number.isInteger(version))
      deny("legacy-user-version-unreadable");
    db.exec(`PRAGMA user_version = ${version}`);
    // Hold the lock from the sidecar check through both filesystem operations.
    db.exec("BEGIN EXCLUSIVE");
    for (const suffix of ["-wal", "-journal"]) {
      if ((statFile(legacy + suffix)?.size ?? 0n) !== 0n)
        deny("legacy-sidecar-not-empty");
    }
    // Unlike rename(), a hard link cannot replace an existing destination.
    if (!resume) linkSync(legacy, destination);
    unlinkSync(legacy);
  } finally {
    db.close();
  }
  return tenantDbPath(root, tenantId);
}

/**
 * Open exactly ONE tenant's SQLite DB file (creating it on first use). The path is resolved +
 * traversal-guarded first, so a malformed `tenantId` throws BEFORE any file is opened or created.
 * The returned connection is bound to a single tenant's file — a cross-tenant read is inexpressible.
 *
 * Callers wanting hybrid retrieval wire the resolved path into the store:
 *   `LocalStore.open({ dim, path: tenantDbPath(root, tenantId) })`.
 */
export function openTenantDb(root: string, tenantId: string): Database {
  const path = tenantDbPath(root, tenantId); // throws (fail-closed) before any open on a bad id
  mkdirSync(resolve(root), { recursive: true });
  selectSqlite();
  return new Database(path, { create: true });
}
