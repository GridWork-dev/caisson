// src/sync/changeset.ts — per-tenant changeset capture. The application-layer analog of the SQLite
// session/changeset extension (which `bun:sqlite` does not expose): a per-replica,
// monotonically-sequenced change log over the canonical local store, plus the tenant-partition
// guard that makes a tenant-A changeset un-appliable to a tenant-B file.
//
// The canonical local store is the authority — the change log MIRRORS local mutations (the edition's
// write path calls `recordUpsert`/`recordDelete` as it writes), and `capture` packages everything
// past a watermark into a tenant-bound, replica-stamped changeset a peer can pull. The reconcile/
// apply/LWW/tombstone halves build on this change log.
//
// Two sync-metadata tables (`sync_meta`, `sync_changelog`) are created idempotently here so capture
// runs standalone; the edition migration assembly folds the same DDL under the ordered, idempotent
// `schema_version` ledger (the sync-metadata columns are migration-versioned + irreversible — no
// rollback past them).
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  type JsonValue,
  ValidationError,
  TenancyError,
  parseStrict,
  strictObject,
  canonicalize,
} from "@caisson-sh/kernel";
import type {
  Changeset,
  ChangesetCapture,
  ChangesetEntry,
  ChangeOp,
  RowValues,
} from "./port.ts";
import { reconcileIncremental, type ReconcileState } from "./tombstone.ts";

// ── boundary schemas (a changeset arriving from a peer is untrusted input — parse `.strict()`) ──────

/** Recursive JSON value — `.finite()` rejects NaN/Infinity so a parsed value is always canonicalizable. */
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

/** A row's column map — a canonicalizable JSON object. */
const rowValuesSchema: z.ZodType<RowValues> = z.record(
  z.string(),
  jsonValueSchema,
);

/**
 * One changeset entry. The cross-field invariant is fail-closed: an `upsert` MUST carry values and a
 * `delete` MUST NOT — a mismatch is a malformed boundary payload, not a silently-coerced one.
 */
const changesetEntrySchema = strictObject({
  table: z.string().min(1),
  pk: z.string().min(1),
  op: z.enum(["upsert", "delete"]),
  values: rowValuesSchema.nullable(),
  updatedAt: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
}).superRefine((entry, ctx) => {
  if (entry.op === "upsert" && entry.values === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "upsert entry requires values",
    });
  }
  if (entry.op === "delete" && entry.values !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "delete entry must not carry values",
    });
  }
});

const changesetSchema: z.ZodType<Changeset> = strictObject({
  tenantId: z.string().min(1),
  replicaId: z.string().min(1),
  until: z.number().int().nonnegative(),
  entries: z.array(changesetEntrySchema),
}).superRefine((cs, ctx) => {
  for (const entry of cs.entries) {
    if (entry.seq > cs.until) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "entry seq exceeds changeset watermark (until)",
      });
      return;
    }
  }
});

/**
 * Validate an untrusted, peer-supplied changeset at the sync transport boundary. Fail-closed: unknown
 * keys, a bad op/values shape, or an entry past the `until` watermark all throw `ValidationError`
 * (redaction-safe — field paths only, never the rejected values). The tenant-partition check is a
 * SEPARATE step. Use {@link ChangesetLog.integrate} for a file-bound receive path.
 */
export function parseChangeset(input: unknown): Changeset {
  return parseStrict(changesetSchema, input);
}

// ── the per-tenant change log ───────────────────────────────────────────────────────────────────

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS sync_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_changelog (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl TEXT NOT NULL,
  pk TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert','delete')),
  payload TEXT,
  updated_at INTEGER NOT NULL
);
`;

interface MetaRow {
  v: string;
}
interface ChangeRow {
  seq: number;
  tbl: string;
  pk: string;
  op: string;
  payload: string | null;
  updated_at: number;
}
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * The per-tenant changeset capture seam (the `ChangesetCapture` half of the `SyncEngine` port). One
 * instance is bound to exactly ONE tenant's already-open SQLite file: the file IS the partition
 * boundary, and `assertApplicable` enforces that an inbound changeset's `tenantId` matches this
 * file before any apply. A stable `replicaId` is minted on first init and persisted in `sync_meta`,
 * so the LWW tiebreak input survives across opens.
 */
export class ChangesetLog implements ChangesetCapture {
  readonly #db: Database;
  readonly #tenantId: string;
  readonly #now: () => number;

  private constructor(db: Database, tenantId: string, now: () => number) {
    this.#db = db;
    this.#tenantId = tenantId;
    this.#now = now;
  }

  /** The tenant this log is bound to. */
  get tenantId(): string {
    return this.#tenantId;
  }

  /** This replica's stable id — the deterministic LWW tiebreak input. */
  get replicaId(): string {
    return this.#readReplicaId();
  }

  #readReplicaId(): string {
    const row = this.#db
      .query<MetaRow, []>("SELECT v FROM sync_meta WHERE k = 'replica_id'")
      .get();
    if (row === null) {
      throw new ValidationError("corrupt sync metadata: missing replica id");
    }
    return row.v;
  }

  /**
   * Open the change log over a tenant's already-resolved SQLite connection. Creates the sync-metadata
   * tables idempotently, then binds `tenantId`: on first use it persists `tenantId` + a fresh
   * `crypto.randomUUID()` replica id; on re-open it asserts the file's stored tenant matches and reuses
   * the replica id. A file already bound to a DIFFERENT tenant fails closed (`TenancyError`) — the
   * file-per-tenant boundary cannot be re-pointed. `now` is injectable for deterministic tests.
   */
  static open(
    db: Database,
    tenantId: string,
    opts: { now?: () => number } = {},
  ): ChangesetLog {
    if (tenantId.length === 0 || tenantId.includes("\0")) {
      throw new ValidationError("changeset log tenantId is invalid", {
        reason: "empty-or-null-byte",
      });
    }
    const tables = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name IN ('sync_meta', 'sync_changelog')",
      )
      .get();
    if (tables?.count !== 2) db.exec(SCHEMA_DDL);

    const log = new ChangesetLog(db, tenantId, opts.now ?? Date.now);
    const current = log.#readTenantBinding();
    if (current !== null) {
      log.#readReplicaId();
      const latest = log.#latestRecordedAt();
      if (latest <= log.#clockFloor(latest)) return log;
    }
    db.transaction(() => {
      const existing = log.#readTenantBinding();
      if (existing === null) {
        const insert = db.prepare("INSERT INTO sync_meta(k, v) VALUES (?, ?)");
        insert.run("tenant_id", tenantId);
        insert.run("replica_id", crypto.randomUUID());
      }
      log.#readReplicaId();
      // Earlier versions could append through a handle that did not update clock_floor.
      const latest = log.#latestRecordedAt();
      if (latest > log.#clockFloor(latest)) log.#storeClock(latest);
    }).immediate();
    return log;
  }

  /**
   * After checking the system clock, use this to identify a locally persisted future clock.
   */
  needsClockRecovery(): boolean {
    return (
      Math.max(this.#clockFloor(), this.#latestRecordedAt()) >
      this.#futureCeiling(this.#wallTime())
    );
  }

  /**
   * Record an upsert of a row's full column values into the change log (mirroring a canonical-store
   * write). Values are stored as canonical JSON so the captured payload is deterministic.
   */
  recordUpsert(table: string, pk: string, values: RowValues): void {
    this.#append(table, pk, "upsert", canonicalize(values));
  }

  /** Record a delete (a tombstone is later materialized from this). */
  recordDelete(table: string, pk: string): void {
    this.#append(table, pk, "delete", null);
  }

  /**
   * Package every local change with `seq > sinceSeq` into a tenant-bound, replica-stamped changeset.
   * `until` is the last sequence included in the batch, or the input watermark for an empty slice.
   */
  capture(sinceSeq: number): Changeset {
    const watermark = Number.isInteger(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
    // Read the identity and rows in one snapshot so recovery cannot mix two epochs.
    return this.#db.transaction(() => {
      const replicaId = this.replicaId;
      const rows = this.#db
        .prepare(
          "SELECT seq, tbl, pk, op, payload, updated_at FROM sync_changelog WHERE seq > ? ORDER BY seq ASC",
        )
        .all(watermark) as ChangeRow[];
      const entries = rows.map((row) => this.#toEntry(row));
      return {
        tenantId: this.#tenantId,
        replicaId,
        until: entries.at(-1)?.seq ?? watermark,
        entries,
      };
    })();
  }

  /**
   * After correcting the wall clock or restoring/cloning a replica, rotate its identity and repair
   * only locally recorded stamps outside the future tolerance. The callback must synchronously
   * replace the materialized rows and merge state on the same connection. Start from the supplied
   * local state and rebuild by pulling every peer from zero. Drop batches under the retired
   * identity, including on peers that accepted its future timestamps. Peers pull the new identity
   * from zero. Retained histories are required for a complete rebuild.
   */
  recoverReplica(replaceState: (local: ReconcileState) => undefined): void {
    if (typeof replaceState !== "function") {
      throw new ValidationError(
        "recoverReplica requires a synchronous merge-state replacement callback",
      );
    }
    this.#db
      .transaction(() => {
        const now = this.#wallTime();
        const ceiling = this.#futureCeiling(now);
        const priorFloor = this.#clockFloor();
        const floor = Math.max(
          now,
          this.#latestRecordedAt(ceiling),
          priorFloor <= ceiling ? priorFloor : 0,
        );
        this.#db
          .query(
            "UPDATE sync_changelog SET updated_at = ? WHERE updated_at > ?",
          )
          .run(floor, ceiling);
        this.#db
          .query("UPDATE sync_meta SET v = ? WHERE k = 'replica_id'")
          .run(crypto.randomUUID());
        this.#storeClock(floor);
        const local = reconcileIncremental(
          { tenantId: this.#tenantId, live: [], tombstones: [] },
          [this.capture(0)],
        );
        if (replaceState(local) !== undefined) {
          throw new ValidationError(
            "replica recovery callback must complete synchronously",
          );
        }
      })
      .immediate();
  }

  /**
   * The tenant-partition guard: a changeset may be applied to this file ONLY if its `tenantId`
   * matches the tenant this log is bound to. A cross-tenant changeset fails closed (`TenancyError`,
   * 404). `integrate` uses this guard. The pure merge functions do not open or check a tenant file.
   */
  assertApplicable(changeset: Changeset): void {
    if (changeset.tenantId !== this.#tenantId) {
      throw new TenancyError(
        "changeset is not applicable to this tenant file",
        {
          reason: "tenant-partition",
        },
      );
    }
  }

  /**
   * Validate an inbound batch and persist its clock before merging. Reject the entire batch if
   * any entry is more than five minutes ahead of this device; leave the peer watermark unchanged
   * so it can be retried after the clock discrepancy is resolved. Call inside the transaction
   * that applies the rows and advances the watermark. Returns the validated batch unchanged.
   */
  integrate(input: unknown): Changeset {
    const changeset = parseChangeset(input);
    this.assertApplicable(changeset);
    if (changeset.entries.length === 0) return changeset;

    const now = this.#wallTime();
    let latest = 0;
    for (const entry of changeset.entries) {
      if (
        entry.updatedAt - now > MAX_FUTURE_SKEW_MS ||
        entry.updatedAt === Number.MAX_SAFE_INTEGER
      ) {
        throw new ValidationError(
          "changeset clock is too far in the future; check both device clocks, then the sender can call recoverReplica() before retrying",
        );
      }
      latest = Math.max(latest, entry.updatedAt);
    }
    this.#db
      .transaction(() => {
        if (changeset.replicaId === this.replicaId) {
          for (const entry of changeset.entries) {
            const row = this.#db
              .query<ChangeRow, [number]>(
                "SELECT seq, tbl, pk, op, payload, updated_at FROM sync_changelog WHERE seq = ?",
              )
              .get(entry.seq);
            if (
              row === null ||
              canonicalize({ ...this.#toEntry(row) }) !==
                canonicalize({ ...entry })
            ) {
              throw new ValidationError(
                "changeset conflicts with this replica identity; recover the copied or restored replica",
              );
            }
          }
          return;
        }
        // Use a millisecond above the peer so a subsequent local write wins even when this
        // replica's id sorts lower. Replaying the batch leaves the same floor.
        this.#storeClock(Math.max(this.#clockFloor(), latest + 1));
      })
      .immediate();
    return changeset;
  }

  // --- internal ---

  #readTenantBinding(): MetaRow | null {
    const current = this.#db
      .query<MetaRow, []>("SELECT v FROM sync_meta WHERE k = 'tenant_id'")
      .get();
    if (current !== null && current.v !== this.#tenantId) {
      throw new TenancyError("changeset log tenant mismatch", {
        reason: "tenant-partition",
      });
    }
    return current;
  }

  #futureCeiling(now: number): number {
    return Math.min(now + MAX_FUTURE_SKEW_MS, Number.MAX_SAFE_INTEGER - 1);
  }

  #wallTime(): number {
    const now = this.#now();
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      now === Number.MAX_SAFE_INTEGER
    ) {
      throw new ValidationError(
        "sync clock must return non-negative integer milliseconds",
      );
    }
    return now;
  }

  #clockFloor(legacyFloor?: number): number {
    const stored = this.#db
      .query<{ v: string }, []>(
        "SELECT v FROM sync_meta WHERE k = 'clock_floor'",
      )
      .get();
    if (stored !== null) {
      const floor = Number(stored.v);
      if (Number.isSafeInteger(floor) && floor >= 0) return floor;
      throw new ValidationError("corrupt sync metadata: invalid clock floor");
    }
    return legacyFloor ?? this.#latestRecordedAt();
  }

  #latestRecordedAt(ceiling = Number.MAX_SAFE_INTEGER): number {
    return (
      this.#db
        .query<{ stamp: number }, [number]>(
          "SELECT COALESCE(MAX(updated_at), 0) AS stamp FROM sync_changelog WHERE updated_at <= ?",
        )
        .get(ceiling)?.stamp ?? 0
    );
  }

  #storeClock(stamp: number): void {
    this.#db
      .query(
        "INSERT INTO sync_meta (k, v) VALUES ('clock_floor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      )
      .run(String(stamp));
  }

  #append(
    table: string,
    pk: string,
    op: ChangeOp,
    payload: string | null,
  ): void {
    if (table.length === 0 || pk.length === 0) {
      throw new ValidationError(
        "changeset row requires a non-empty table and pk",
      );
    }
    this.#db
      .transaction(() => {
        const stamp = Math.max(this.#wallTime(), this.#clockFloor());
        this.#db
          .query(
            "INSERT INTO sync_changelog(tbl, pk, op, payload, updated_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(table, pk, op, payload, stamp);
        this.#storeClock(stamp);
      })
      .immediate();
  }

  #toEntry(row: ChangeRow): ChangesetEntry {
    const op: ChangeOp = row.op === "delete" ? "delete" : "upsert";
    let values: RowValues | null = null;
    if (op === "upsert") {
      if (row.payload === null) {
        throw new ValidationError("corrupt change log: upsert without payload");
      }
      // JSON.parse returns `any`; parseStrict re-validates it back into a typed RowValues.
      values = parseStrict(rowValuesSchema, JSON.parse(row.payload));
    }
    return {
      table: row.tbl,
      pk: row.pk,
      op,
      values,
      updatedAt: row.updated_at,
      seq: row.seq,
    };
  }
}
